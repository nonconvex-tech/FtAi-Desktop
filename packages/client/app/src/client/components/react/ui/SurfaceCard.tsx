import { forwardRef, type ComponentPropsWithoutRef } from 'react'
import { cn } from '@/lib/utils'

const FRAME = 'border border-(--settings-card-border) bg-(--settings-card-bg) text-card-foreground'
// 分隔线由卡片画在相邻的直接子项之间，首项怎么增减都不会留下悬空的线。不成行的内容要先包一层，否则每段都会被划线。
const DIVIDED = '*:not-first:border-t *:not-first:border-(--settings-card-divider)'

const VARIANTS = {
  section: `${FRAME} ${DIVIDED} overflow-hidden rounded-xl`,
  form: `${FRAME} flex flex-col gap-4 overflow-hidden rounded-xl p-4`,
  inset: `${FRAME} ${DIVIDED} overflow-y-auto rounded-lg`,
  output: 'chat-output-card',
}

export interface SurfaceCardProps extends ComponentPropsWithoutRef<'div'> {
  /**
   * - `section`（默认）：设置页、功能页与能力中心的分组卡片，直接子项之间自动画分隔线；
   * - `form`：表单卡片，字段纵向排列，自带内边距，不画分隔线；
   * - `inset`：弹窗里的列表框，圆角小一档，限高后自己滚动，同样自动画分隔线；
   * - `output`：对话产出卡。
   */
  variant?: 'section' | 'form' | 'inset' | 'output'
  /** 语义标签，默认 `section`。 */
  as?: 'section' | 'div' | 'ul'
}

/** 设置、功能页与弹窗里的表面卡片；侧栏导航与密集行情表不用。 */
export const SurfaceCard = forwardRef<HTMLDivElement, SurfaceCardProps>(function SurfaceCard(
  { variant = 'section', as = 'section', className, ...props },
  ref,
) {
  // 三种标签的属性在这里没有差别，统一按 div 检查类型。
  const Component = as as 'div'
  return <Component {...props} ref={ref} className={cn(VARIANTS[variant], className)} />
})

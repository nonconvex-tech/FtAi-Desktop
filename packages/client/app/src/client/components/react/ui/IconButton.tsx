import { forwardRef } from 'react'
import { cn } from '@/lib/utils'
import { Button, type ButtonProps } from './Button'

/** 三档按钮尺寸 24 / 28 / 32px；每档的第二项是带文字时用的等高档位。 */
const SIZES = { sm: ['icon-xs', 'xs'], md: ['icon-sm', 'sm'], lg: ['icon', 'md'] } as const

export type IconButtonProps = Omit<ButtonProps, 'variant' | 'size'> & {
  size?: keyof typeof SIZES
  /** 图标后带数字或短文字时放开宽度，高度不变。 */
  wide?: boolean
  /** 当前页（如设置已打开）：常驻强档底色。 */
  active?: boolean
}

/**
 * 三级图标按钮：窗口栏、侧栏头部与底栏、页面与面板工具栏、摘要栏行尾的纯图标入口共用这一套取值。
 * 图标大小与描边不在这里另写，沿用按钮档位（24px 配 14px 图标，28 与 32px 配 16px）和图标库默认描边，与应用里其他按钮的图标一致。
 *
 * 底色：悬停与菜单展开用侧栏行的轻档，按下、保持按下（`aria-pressed`）与当前页用强档。
 * `data-[state=open]:active:` 单列一条：展开态与按下态同时成立时仍取强档，不被排在后面的展开态压回轻档。
 *
 * 颜色：Tabler 把轮廓拆成多段 path，半透明颜色会在 path 交叠处叠色发深。所以按钮自身用 `--icon-tertiary`（数字等文字跟它），
 * 直属图标改用不透明前景色、由整枚 svg 的 opacity 表达三级层级（先合成再混合）；悬停、展开、按下与当前态恢复前景色。
 */
export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { size = 'md', wide = false, active, className, ...props }, ref,
) {
  return (
    <Button
      ref={ref}
      variant="ghost"
      size={SIZES[size][wide ? 1 : 0]}
      aria-current={active ? 'page' : undefined}
      {...props}
      className={cn(
        'relative shrink-0 rounded-md',
        'hover:bg-sidebar-row-fill active:bg-sidebar-row-fill-strong aria-pressed:bg-sidebar-row-fill-strong data-[state=open]:bg-sidebar-row-fill data-[state=open]:active:bg-sidebar-row-fill-strong aria-[current=page]:bg-sidebar-row-fill-strong',
        'text-icon-tertiary hover:text-foreground active:text-foreground aria-pressed:text-foreground data-[state=open]:text-foreground aria-[current=page]:text-foreground',
        '[&>svg]:text-foreground [&>svg]:opacity-(--icon-tertiary-opacity) hover:[&>svg]:opacity-100 active:[&>svg]:opacity-100 aria-pressed:[&>svg]:opacity-100 data-[state=open]:[&>svg]:opacity-100 aria-[current=page]:[&>svg]:opacity-100',
        className,
      )}
    />
  )
})

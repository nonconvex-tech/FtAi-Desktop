import { forwardRef, type ComponentPropsWithoutRef } from 'react'
import { cva } from 'class-variance-authority'
import { SIDEBAR_ROW_PADDING_X } from '@/components/app/sidebar/indent'
import { cn } from '@/lib/utils'

/**
 * 主窗口侧栏里的一行的外观：高度 30px、圆角、图标 16px 与描边、悬停和选中两档底色只在这里定义。
 *
 * 悬停用 `sidebar-row-fill`，选中（`data-[active=true]`）与按下用 `sidebar-row-fill-strong`。
 * 这两个 token 是「纯黑/纯白 + alpha」的 scrim，不是带色 token 加透明度：侧栏坐在 macOS vibrancy 的半透明底上，
 * `bg-sidebar-accent/70` 这类带色 alpha 会把桌面壁纸混进来，深色壁纸下 hover 反而比底色更浅（详见 styles/index.css）。
 * `data-[active=true]:hover:` 与 `data-[state=open]:hover:` 必须一并声明：它们的选择器比裸 `hover:` 更具体，
 * 缺一个就会让选中行或菜单展开中的行 hover 时跳档。
 */
export const sidebarRowVariants = cva(
  `sidebar-menu-button-motion focus-ring flex w-full items-center gap-2 overflow-hidden rounded-md py-2 ${SIDEBAR_ROW_PADDING_X} text-left text-base leading-5 hover:bg-sidebar-row-fill hover:text-sidebar-accent-foreground active:bg-sidebar-row-fill-strong active:text-sidebar-accent-foreground disabled:pointer-events-none disabled:opacity-50 aria-disabled:pointer-events-none aria-disabled:opacity-50 data-[active=true]:bg-sidebar-row-fill-strong data-[active=true]:text-sidebar-accent-foreground data-[active=true]:hover:bg-sidebar-row-fill-strong data-[state=open]:hover:bg-sidebar-row-fill data-[state=open]:hover:text-sidebar-accent-foreground [&>svg]:size-4 [&>svg]:shrink-0 [&>svg]:[stroke-width:var(--app-shell-icon-stroke)]`,
  {
    variants: {
      multiline: {
        false: 'h-7.5',
        true: 'h-auto min-h-7.5 items-start py-1.5',
      },
      overflow: {
        ellipsis: '[&>span:last-child]:truncate',
        // 不出省略号、直接裁切：标题自己做渐隐与滚动（OverflowLabel），行只负责不让它撑破。
        clip: '[&>span:last-child]:overflow-hidden [&>span:last-child]:whitespace-nowrap [&>span:last-child]:text-clip',
        none: '',
      },
    },
    defaultVariants: { multiline: false, overflow: 'ellipsis' },
  },
)

export interface SidebarRowProps extends ComponentPropsWithoutRef<'button'> {
  /** 当前页或当前会话：强档底色，并标 `aria-current="page"`。 */
  active?: boolean
  /** 标题下还有第二行：高度随内容，至少一行高，内容顶对齐。 */
  multiline?: boolean
  /** 行内最后一个 `span` 的溢出方式：默认省略号；`clip` 只裁切不出省略号；`none` 不管，由子元素自己处理。 */
  overflow?: 'ellipsis' | 'clip' | 'none'
}

/**
 * 主窗口侧栏里的一行：一级导航、设置分组里的页面、项目、会话，以及插件在侧栏里列的条目。
 * 调用方的 `className` 只放布局（给行尾操作让位的右内边距、拖窗豁免），不改高度、圆角、颜色与字号。
 */
export const SidebarRow = forwardRef<HTMLButtonElement, SidebarRowProps>(function SidebarRow(
  { active, multiline = false, overflow, className, ...props },
  ref,
) {
  return (
    <button
      ref={ref}
      type="button"
      data-sidebar="menu-button"
      data-active={active}
      data-multiline={multiline ? 'true' : undefined}
      aria-current={active ? 'page' : undefined}
      {...props}
      className={cn(sidebarRowVariants({ multiline, overflow }), className)}
    />
  )
})

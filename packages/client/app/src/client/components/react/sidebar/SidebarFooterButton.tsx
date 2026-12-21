import { forwardRef, type ComponentPropsWithoutRef } from 'react'
import { cn } from '@/lib/utils'
import { Button } from '../ui/Button'

/**
 * 侧栏底栏的纯图标按钮（设置、设备，以及插件放进 `railFooter` 槽位的入口）：32px 方形、18px 细线图标。
 * 悬停与菜单展开用侧栏行的轻档底色，按下与当前页（`active`）用强档；图标的三级颜色层级由 `icon-button-tertiary` 给。
 * `data-[state=open]:active:` 单列一条：展开态与按下态同时成立时仍取强档，不被排在后面的展开态压回轻档。
 */
export const SidebarFooterButton = forwardRef<HTMLButtonElement, ComponentPropsWithoutRef<'button'> & { active?: boolean }>(
  function SidebarFooterButton({ active, className, ...props }, ref) {
    return (
      <Button
        ref={ref}
        variant="ghost"
        size="icon"
        aria-current={active ? 'page' : undefined}
        {...props}
        className={cn(
          'icon-button-tertiary relative shrink-0 rounded-md hover:bg-sidebar-row-fill active:bg-sidebar-row-fill-strong data-[state=open]:bg-sidebar-row-fill data-[state=open]:active:bg-sidebar-row-fill-strong aria-[current=page]:bg-sidebar-row-fill-strong [&_svg]:size-4.5 [&_svg]:[stroke-width:var(--app-shell-icon-stroke)]',
          className,
        )}
      />
    )
  },
)

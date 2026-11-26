import type { VariantProps } from "class-variance-authority"
import { cva } from "class-variance-authority"

/**
 * hover 与选中两档统一在这里定义：hover 用 `sidebar-row-fill`，选中态
 * （`data-[active=true]`）与按下态用 `sidebar-row-fill-strong`。
 *
 * 这两个 token 是「纯黑/纯白 + alpha」的 scrim，不是带色 token 加透明度。侧栏坐在 macOS
 * vibrancy 的半透明底上，`bg-sidebar-accent/70` 这类带色 alpha 会把桌面壁纸混进来，
 * 深色壁纸下 hover 反而比底色更浅，明暗方向随壁纸翻转（详见 styles/index.css 的说明）。
 * 调用方不要改回 `bg-sidebar-accent/xx`，也不要用 `hover:!bg-...` 之类的 `!important`
 * 逐处覆盖——正是这种逐处覆盖让漏覆盖的项目行 hover 比会话行更重。
 * `data-[active=true]:hover:` 与 `data-[state=open]:hover:` 必须一并声明：
 * 它们的选择器比裸 `hover:` 更具体，缺一个就会让选中行或展开中的折叠行 hover 时跳档。
 */
export const sidebarMenuButtonVariants = cva(
  "peer/menu-button sidebar-menu-button-motion flex w-full items-center gap-2 overflow-hidden rounded-md p-2 text-left text-nav leading-5 outline-none hover:bg-sidebar-row-fill hover:text-sidebar-accent-foreground focus-visible:ring-[3px] focus-visible:ring-sidebar-ring/25 active:bg-sidebar-row-fill-strong active:text-sidebar-accent-foreground disabled:pointer-events-none disabled:opacity-50 group-has-[[data-sidebar=menu-action]]/menu-item:pr-8 aria-disabled:pointer-events-none aria-disabled:opacity-50 data-[active=true]:bg-sidebar-row-fill-strong data-[active=true]:text-sidebar-accent-foreground data-[active=true]:hover:bg-sidebar-row-fill-strong data-[state=open]:hover:bg-sidebar-row-fill data-[state=open]:hover:text-sidebar-accent-foreground group-data-[collapsible=icon]:!size-8 group-data-[collapsible=icon]:!p-2 [&>span:last-child]:truncate [&>svg]:size-4 [&>svg]:shrink-0",
  {
    variants: {
      variant: {
        default: "hover:bg-sidebar-row-fill hover:text-sidebar-accent-foreground",
        outline:
          "bg-background shadow-[0_0_0_1px_var(--sidebar-border)] hover:bg-sidebar-row-fill hover:text-sidebar-accent-foreground hover:shadow-[0_0_0_1px_var(--sidebar-accent)]",
      },
      size: {
        default: "h-8",
        sm: "h-7",
        lg: "h-12 group-data-[collapsible=icon]:!p-0",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
)

export type SidebarMenuButtonVariants = VariantProps<typeof sidebarMenuButtonVariants>

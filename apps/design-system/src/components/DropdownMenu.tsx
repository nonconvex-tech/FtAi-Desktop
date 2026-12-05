import * as DropdownMenuPrimitive from "@radix-ui/react-dropdown-menu"
import { IconCheck, IconChevronRight } from "@tabler/icons-react"
import { forwardRef, type ComponentPropsWithoutRef, type ComponentRef, type ReactNode } from "react"
import { cn } from "@ftai/design-system"

/*
 * 菜单的交互规则（下拉菜单与右键菜单共用外观，见 ContextMenu.tsx）：
 * - 进场：从触发点长出来（transform-origin 由 Radix 给），朝弹出方向位移 4px + 从 96% 放大，160ms ease-enter；
 * - 退场：只淡出，100ms ease-exit，不反向缩放；
 * - 菜单项 hover 与键盘高亮都用 data-highlighted，底色瞬时切换；
 * - 最多 288px 高（10 行），超出在菜单内部滚动；
 * - 圆角同心：菜单 12px + 内边距 4px → 菜单项 8px。
 */

/** 菜单外观的共享类：DropdownMenu 与 ContextMenu 只在定位变量和动效上不同，其余一律用这里的类。 */
export const menuStyles = {
  content:
    "z-(--z-overlay) min-w-[180px] max-w-[320px] overflow-y-auto overscroll-contain rounded-lg bg-popover p-1 text-popover-foreground shadow-overlay outline-none",
  item: [
    "group relative flex h-control-sm cursor-default select-none items-center gap-2 rounded-md px-2 text-control outline-none",
    "data-[highlighted]:bg-hover data-[disabled]:pointer-events-none data-[disabled]:opacity-40",
    "data-[destructive]:text-destructive data-[destructive]:data-[highlighted]:bg-destructive/10",
    // inset：没有图标的项留出图标位，与同一菜单里带图标或勾选的项对齐（8 + 16 + 8 = 32px）
    "data-[inset]:pl-8",
  ].join(" "),
  /** 子菜单打开期间触发项保持高亮，指针移进子菜单时不丢失位置感 */
  subTrigger: "data-[state=open]:bg-hover",
  label: "flex h-control-xs select-none items-center px-2 text-caption font-medium text-faint-foreground data-[inset]:pl-8",
  separator: "-mx-1 my-1 h-px bg-border-subtle",
  icon: "flex size-4 shrink-0 items-center justify-center text-muted-foreground group-data-[destructive]:text-current [&>svg]:size-4",
  indicator: "flex size-4 shrink-0 items-center justify-center [&>svg]:size-4",
  shortcut: "ml-auto shrink-0 pl-4 font-sans text-small tracking-wide text-faint-foreground",
  chevron: "ml-auto size-4 shrink-0 text-faint-foreground",
} as const

export interface MenuItemBodyProps {
  icon?: ReactNode
  shortcut?: string
  children?: ReactNode
}

/** 菜单项内部排布：图标位、文字（超长截断）、右侧快捷键。两种菜单共用。 */
export function MenuItemBody({ icon, shortcut, children }: MenuItemBodyProps) {
  return (
    <>
      {icon && <span className={menuStyles.icon}>{icon}</span>}
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {shortcut && <kbd className={menuStyles.shortcut}>{shortcut}</kbd>}
    </>
  )
}

export const DropdownMenu = DropdownMenuPrimitive.Root
export const DropdownMenuTrigger = DropdownMenuPrimitive.Trigger
export const DropdownMenuGroup = DropdownMenuPrimitive.Group
export const DropdownMenuRadioGroup = DropdownMenuPrimitive.RadioGroup
export const DropdownMenuSub = DropdownMenuPrimitive.Sub

export const DropdownMenuContent = forwardRef<
  ComponentRef<typeof DropdownMenuPrimitive.Content>,
  ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Content>
>(function DropdownMenuContent({ className, sideOffset = 6, align = "start", collisionPadding = 8, ...props }, ref) {
  return (
    <DropdownMenuPrimitive.Portal>
      <DropdownMenuPrimitive.Content
        ref={ref}
        sideOffset={sideOffset}
        align={align}
        collisionPadding={collisionPadding}
        className={cn(
          menuStyles.content,
          "max-h-[min(288px,var(--radix-dropdown-menu-content-available-height))]",
          "origin-(--radix-dropdown-menu-content-transform-origin) pop-from-side",
          "data-[state=open]:animate-pop-in data-[state=closed]:animate-pop-out",
          className,
        )}
        {...props}
      />
    </DropdownMenuPrimitive.Portal>
  )
})

export interface DropdownMenuItemProps extends ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Item>, Omit<MenuItemBodyProps, "children"> {
  /** 删除、移除等不可撤销的操作：红字，高亮时浅红底 */
  destructive?: boolean
  /** 没有图标时留出图标位，与同组带图标的项对齐 */
  inset?: boolean
}

export const DropdownMenuItem = forwardRef<ComponentRef<typeof DropdownMenuPrimitive.Item>, DropdownMenuItemProps>(
  function DropdownMenuItem({ className, icon, shortcut, destructive, inset, children, ...props }, ref) {
    return (
      <DropdownMenuPrimitive.Item
        ref={ref}
        data-destructive={destructive || undefined}
        data-inset={inset || undefined}
        className={cn(menuStyles.item, className)}
        {...props}
      >
        <MenuItemBody icon={icon} shortcut={shortcut}>
          {children}
        </MenuItemBody>
      </DropdownMenuPrimitive.Item>
    )
  },
)

export interface DropdownMenuCheckboxItemProps extends ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.CheckboxItem> {
  shortcut?: string
}

/** 勾选项：对勾占图标位，未勾选时留空，文字与带图标的项对齐。 */
export const DropdownMenuCheckboxItem = forwardRef<
  ComponentRef<typeof DropdownMenuPrimitive.CheckboxItem>,
  DropdownMenuCheckboxItemProps
>(function DropdownMenuCheckboxItem({ className, shortcut, children, ...props }, ref) {
  return (
    <DropdownMenuPrimitive.CheckboxItem ref={ref} className={cn(menuStyles.item, className)} {...props}>
      <span className={menuStyles.indicator}>
        <DropdownMenuPrimitive.ItemIndicator>
          <IconCheck />
        </DropdownMenuPrimitive.ItemIndicator>
      </span>
      <MenuItemBody shortcut={shortcut}>{children}</MenuItemBody>
    </DropdownMenuPrimitive.CheckboxItem>
  )
})

export interface DropdownMenuRadioItemProps extends ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.RadioItem> {
  shortcut?: string
}

/** 单选项：与勾选项同一个对勾（对齐 macOS），读屏靠 menuitemradio 角色区分。 */
export const DropdownMenuRadioItem = forwardRef<ComponentRef<typeof DropdownMenuPrimitive.RadioItem>, DropdownMenuRadioItemProps>(
  function DropdownMenuRadioItem({ className, shortcut, children, ...props }, ref) {
    return (
      <DropdownMenuPrimitive.RadioItem ref={ref} className={cn(menuStyles.item, className)} {...props}>
        <span className={menuStyles.indicator}>
          <DropdownMenuPrimitive.ItemIndicator>
            <IconCheck />
          </DropdownMenuPrimitive.ItemIndicator>
        </span>
        <MenuItemBody shortcut={shortcut}>{children}</MenuItemBody>
      </DropdownMenuPrimitive.RadioItem>
    )
  },
)

export interface DropdownMenuLabelProps extends ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Label> {
  inset?: boolean
}

export const DropdownMenuLabel = forwardRef<ComponentRef<typeof DropdownMenuPrimitive.Label>, DropdownMenuLabelProps>(
  function DropdownMenuLabel({ className, inset, ...props }, ref) {
    return (
      <DropdownMenuPrimitive.Label ref={ref} data-inset={inset || undefined} className={cn(menuStyles.label, className)} {...props} />
    )
  },
)

export const DropdownMenuSeparator = forwardRef<
  ComponentRef<typeof DropdownMenuPrimitive.Separator>,
  ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Separator>
>(function DropdownMenuSeparator({ className, ...props }, ref) {
  return <DropdownMenuPrimitive.Separator ref={ref} className={cn(menuStyles.separator, className)} {...props} />
})

export interface DropdownMenuSubTriggerProps extends ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.SubTrigger> {
  icon?: ReactNode
  inset?: boolean
}

export const DropdownMenuSubTrigger = forwardRef<ComponentRef<typeof DropdownMenuPrimitive.SubTrigger>, DropdownMenuSubTriggerProps>(
  function DropdownMenuSubTrigger({ className, icon, inset, children, ...props }, ref) {
    return (
      <DropdownMenuPrimitive.SubTrigger
        ref={ref}
        data-inset={inset || undefined}
        className={cn(menuStyles.item, menuStyles.subTrigger, className)}
        {...props}
      >
        <MenuItemBody icon={icon}>{children}</MenuItemBody>
        <IconChevronRight className={menuStyles.chevron} />
      </DropdownMenuPrimitive.SubTrigger>
    )
  },
)

/**
 * 子菜单：与父菜单留 2px 缝（sideOffset 6 = 父菜单内边距 4 + 2），
 * 上移 4px 让子菜单第一项与触发项同一行。放进 Portal，免得被父菜单的滚动容器裁掉。
 */
export const DropdownMenuSubContent = forwardRef<
  ComponentRef<typeof DropdownMenuPrimitive.SubContent>,
  ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.SubContent>
>(function DropdownMenuSubContent({ className, sideOffset = 6, alignOffset = -4, collisionPadding = 8, ...props }, ref) {
  return (
    <DropdownMenuPrimitive.Portal>
      <DropdownMenuPrimitive.SubContent
        ref={ref}
        sideOffset={sideOffset}
        alignOffset={alignOffset}
        collisionPadding={collisionPadding}
        className={cn(
          menuStyles.content,
          "max-h-[min(288px,var(--radix-dropdown-menu-content-available-height))]",
          "origin-(--radix-dropdown-menu-content-transform-origin) pop-from-side",
          "data-[state=open]:animate-pop-in data-[state=closed]:animate-pop-out",
          className,
        )}
        {...props}
      />
    </DropdownMenuPrimitive.Portal>
  )
})

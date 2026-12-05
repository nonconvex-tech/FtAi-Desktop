import * as ContextMenuPrimitive from "@radix-ui/react-context-menu"
import { IconCheck, IconChevronRight } from "@tabler/icons-react"
import { forwardRef, type ComponentPropsWithoutRef, type ComponentRef, type ReactNode } from "react"
import { cn } from "@ftai/design-system"
import { MenuItemBody, menuStyles, type MenuItemBodyProps } from "./DropdownMenu"

/*
 * 右键菜单：外观与下拉菜单完全相同（共用 menuStyles），只有动效不同——
 * 进场不播动画，在指针处直接出现。右键是高频操作，对齐 macOS：菜单要「已经在那里」，
 * 160ms 的放大在连续右键时会显得拖沓。退场仍是 100ms 淡出（macOS 的菜单关闭时也会淡出）。
 * 子菜单同理：进场瞬时，退场淡出。
 */

export const ContextMenu = ContextMenuPrimitive.Root
export const ContextMenuTrigger = ContextMenuPrimitive.Trigger
export const ContextMenuGroup = ContextMenuPrimitive.Group
export const ContextMenuRadioGroup = ContextMenuPrimitive.RadioGroup
export const ContextMenuSub = ContextMenuPrimitive.Sub

export const ContextMenuContent = forwardRef<
  ComponentRef<typeof ContextMenuPrimitive.Content>,
  ComponentPropsWithoutRef<typeof ContextMenuPrimitive.Content>
>(function ContextMenuContent({ className, collisionPadding = 8, ...props }, ref) {
  return (
    <ContextMenuPrimitive.Portal>
      <ContextMenuPrimitive.Content
        ref={ref}
        collisionPadding={collisionPadding}
        className={cn(
          menuStyles.content,
          "max-h-[min(288px,var(--radix-context-menu-content-available-height))]",
          "data-[state=closed]:animate-pop-out",
          className,
        )}
        {...props}
      />
    </ContextMenuPrimitive.Portal>
  )
})

export interface ContextMenuItemProps extends ComponentPropsWithoutRef<typeof ContextMenuPrimitive.Item>, Omit<MenuItemBodyProps, "children"> {
  destructive?: boolean
  inset?: boolean
}

export const ContextMenuItem = forwardRef<ComponentRef<typeof ContextMenuPrimitive.Item>, ContextMenuItemProps>(
  function ContextMenuItem({ className, icon, shortcut, destructive, inset, children, ...props }, ref) {
    return (
      <ContextMenuPrimitive.Item
        ref={ref}
        data-destructive={destructive || undefined}
        data-inset={inset || undefined}
        className={cn(menuStyles.item, className)}
        {...props}
      >
        <MenuItemBody icon={icon} shortcut={shortcut}>
          {children}
        </MenuItemBody>
      </ContextMenuPrimitive.Item>
    )
  },
)

export interface ContextMenuCheckboxItemProps extends ComponentPropsWithoutRef<typeof ContextMenuPrimitive.CheckboxItem> {
  shortcut?: string
}

export const ContextMenuCheckboxItem = forwardRef<ComponentRef<typeof ContextMenuPrimitive.CheckboxItem>, ContextMenuCheckboxItemProps>(
  function ContextMenuCheckboxItem({ className, shortcut, children, ...props }, ref) {
    return (
      <ContextMenuPrimitive.CheckboxItem ref={ref} className={cn(menuStyles.item, className)} {...props}>
        <span className={menuStyles.indicator}>
          <ContextMenuPrimitive.ItemIndicator>
            <IconCheck />
          </ContextMenuPrimitive.ItemIndicator>
        </span>
        <MenuItemBody shortcut={shortcut}>{children}</MenuItemBody>
      </ContextMenuPrimitive.CheckboxItem>
    )
  },
)

export interface ContextMenuRadioItemProps extends ComponentPropsWithoutRef<typeof ContextMenuPrimitive.RadioItem> {
  shortcut?: string
}

export const ContextMenuRadioItem = forwardRef<ComponentRef<typeof ContextMenuPrimitive.RadioItem>, ContextMenuRadioItemProps>(
  function ContextMenuRadioItem({ className, shortcut, children, ...props }, ref) {
    return (
      <ContextMenuPrimitive.RadioItem ref={ref} className={cn(menuStyles.item, className)} {...props}>
        <span className={menuStyles.indicator}>
          <ContextMenuPrimitive.ItemIndicator>
            <IconCheck />
          </ContextMenuPrimitive.ItemIndicator>
        </span>
        <MenuItemBody shortcut={shortcut}>{children}</MenuItemBody>
      </ContextMenuPrimitive.RadioItem>
    )
  },
)

export interface ContextMenuLabelProps extends ComponentPropsWithoutRef<typeof ContextMenuPrimitive.Label> {
  inset?: boolean
}

export const ContextMenuLabel = forwardRef<ComponentRef<typeof ContextMenuPrimitive.Label>, ContextMenuLabelProps>(
  function ContextMenuLabel({ className, inset, ...props }, ref) {
    return <ContextMenuPrimitive.Label ref={ref} data-inset={inset || undefined} className={cn(menuStyles.label, className)} {...props} />
  },
)

export const ContextMenuSeparator = forwardRef<
  ComponentRef<typeof ContextMenuPrimitive.Separator>,
  ComponentPropsWithoutRef<typeof ContextMenuPrimitive.Separator>
>(function ContextMenuSeparator({ className, ...props }, ref) {
  return <ContextMenuPrimitive.Separator ref={ref} className={cn(menuStyles.separator, className)} {...props} />
})

export interface ContextMenuSubTriggerProps extends ComponentPropsWithoutRef<typeof ContextMenuPrimitive.SubTrigger> {
  icon?: ReactNode
  inset?: boolean
}

export const ContextMenuSubTrigger = forwardRef<ComponentRef<typeof ContextMenuPrimitive.SubTrigger>, ContextMenuSubTriggerProps>(
  function ContextMenuSubTrigger({ className, icon, inset, children, ...props }, ref) {
    return (
      <ContextMenuPrimitive.SubTrigger
        ref={ref}
        data-inset={inset || undefined}
        className={cn(menuStyles.item, menuStyles.subTrigger, className)}
        {...props}
      >
        <MenuItemBody icon={icon}>{children}</MenuItemBody>
        <IconChevronRight className={menuStyles.chevron} />
      </ContextMenuPrimitive.SubTrigger>
    )
  },
)

/** 子菜单的偏移与 DropdownMenuSubContent 相同：留 2px 缝，第一项与触发项同一行。 */
export const ContextMenuSubContent = forwardRef<
  ComponentRef<typeof ContextMenuPrimitive.SubContent>,
  ComponentPropsWithoutRef<typeof ContextMenuPrimitive.SubContent>
>(function ContextMenuSubContent({ className, sideOffset = 6, alignOffset = -4, collisionPadding = 8, ...props }, ref) {
  return (
    <ContextMenuPrimitive.Portal>
      <ContextMenuPrimitive.SubContent
        ref={ref}
        sideOffset={sideOffset}
        alignOffset={alignOffset}
        collisionPadding={collisionPadding}
        className={cn(
          menuStyles.content,
          "max-h-[min(288px,var(--radix-context-menu-content-available-height))]",
          "data-[state=closed]:animate-pop-out",
          className,
        )}
        {...props}
      />
    </ContextMenuPrimitive.Portal>
  )
})

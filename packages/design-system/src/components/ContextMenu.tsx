import * as ContextMenuPrimitive from "@radix-ui/react-context-menu"
import { IconCheck, IconChevronRight } from "@tabler/icons-react"
import { forwardRef, useEffect, useRef, useState, type ComponentPropsWithoutRef, type ComponentRef, type ReactNode } from "react"
import { cn } from "../lib/cn"
import { EscapeLayer } from "../lib/escape-layer"
import { stillWhileClosing } from "../lib/menu-pointer"
import { usePortalContainer } from "../lib/portal-container"
import { MenuCheckIndicator, MenuItemBody, menuStyles, type MenuCheckboxItemProps, type MenuItemBodyProps, type MenuSelectableItemProps } from "./DropdownMenu"

/*
 * 右键菜单：外观与下拉菜单完全相同（共用 menuStyles），只有动效不同——
 * 进场不播动画，在指针处直接出现。右键是高频操作，对齐 macOS：菜单要「已经在那里」，
 * 160ms 的放大在连续右键时会显得拖沓。退场仍是 100ms 淡出（macOS 的菜单关闭时也会淡出）。
 * 子菜单同理：进场瞬时，退场淡出。
 */

/**
 * 右键菜单的根：打开推迟一帧，关闭即时。
 * Radix 的 Trigger 在 contextmenu 里把点击坐标存进 state，锚点要等 PopperAnchor 的 effect 才换；内容若在同一次提交里挂载，
 * 会先按旧锚点（首次是视口左上角）定位并画出一帧，下一帧才跳到点击处，慢机上能看见菜单从左上角闪过来。
 * 推迟到下一帧再打开时锚点已经就位，内容首帧就在点击处。受控与非受控都支持（Root 没有 defaultOpen）。
 */
export function ContextMenu({ open: openProp, onOpenChange, ...props }: ComponentPropsWithoutRef<typeof ContextMenuPrimitive.Root>) {
  const [uncontrolled, setUncontrolled] = useState(false)
  const frame = useRef(0)
  // 卸载时取消还没执行的打开，免得在已卸载的组件上置状态或回调调用方
  useEffect(() => () => cancelAnimationFrame(frame.current), [])
  const change = (next: boolean) => {
    // 新的开合请求覆盖还在等待的打开：打开后马上关掉（如快速右键再 Esc）时不会在下一帧又弹出来
    cancelAnimationFrame(frame.current)
    const apply = () => {
      if (openProp === undefined) setUncontrolled(next)
      onOpenChange?.(next)
    }
    if (next) frame.current = requestAnimationFrame(apply)
    else apply()
  }
  return <ContextMenuPrimitive.Root {...props} open={openProp ?? uncontrolled} onOpenChange={change} />
}
export const ContextMenuTrigger = ContextMenuPrimitive.Trigger
export const ContextMenuGroup = ContextMenuPrimitive.Group
export const ContextMenuRadioGroup = ContextMenuPrimitive.RadioGroup
export const ContextMenuSub = ContextMenuPrimitive.Sub

export const ContextMenuContent = forwardRef<
  ComponentRef<typeof ContextMenuPrimitive.Content>,
  ComponentPropsWithoutRef<typeof ContextMenuPrimitive.Content>
>(function ContextMenuContent({ className, collisionPadding = 8, ...props }, ref) {
  const container = usePortalContainer()
  return (
    <EscapeLayer>
      {(layer) => (
        <ContextMenuPrimitive.Portal container={container}>
          <ContextMenuPrimitive.Content
            ref={ref}
            collisionPadding={collisionPadding}
            {...props}
            {...layer}
            className={cn(
              menuStyles.content,
              "max-h-[min(288px,var(--radix-context-menu-content-available-height))]",
              "data-[state=closed]:animate-pop-out",
              className,
            )}
          />
        </ContextMenuPrimitive.Portal>
      )}
    </EscapeLayer>
  )
})

export interface ContextMenuItemProps extends ComponentPropsWithoutRef<typeof ContextMenuPrimitive.Item>, Omit<MenuItemBodyProps, "children"> {
  destructive?: boolean
  inset?: boolean
}

export const ContextMenuItem = forwardRef<ComponentRef<typeof ContextMenuPrimitive.Item>, ContextMenuItemProps>(
  function ContextMenuItem({ className, icon, shortcut, description, multiline, destructive, inset, children, ...props }, ref) {
    return (
      <ContextMenuPrimitive.Item
        ref={ref}
        data-destructive={destructive || undefined}
        data-inset={inset || undefined}
        data-multiline={multiline || undefined}
        className={cn(menuStyles.item, className)}
        {...stillWhileClosing(props)}
      >
        <MenuItemBody icon={icon} shortcut={shortcut} description={description} multiline={multiline}>
          {children}
        </MenuItemBody>
      </ContextMenuPrimitive.Item>
    )
  },
)

export interface ContextMenuCheckboxItemProps
  extends Omit<ComponentPropsWithoutRef<typeof ContextMenuPrimitive.CheckboxItem>, "checked">,
    MenuCheckboxItemProps {}

export const ContextMenuCheckboxItem = forwardRef<ComponentRef<typeof ContextMenuPrimitive.CheckboxItem>, ContextMenuCheckboxItemProps>(
  function ContextMenuCheckboxItem({ className, checked, box, icon, shortcut, description, multiline, destructive, children, ...props }, ref) {
    return (
      <ContextMenuPrimitive.CheckboxItem
        ref={ref}
        checked={checked}
        data-destructive={destructive || undefined}
        data-multiline={multiline || undefined}
        className={cn(menuStyles.item, className)}
        {...stillWhileClosing(props)}
      >
        <MenuCheckIndicator checked={checked} box={box} />
        <MenuItemBody icon={icon} shortcut={shortcut} description={description} multiline={multiline}>
          {children}
        </MenuItemBody>
      </ContextMenuPrimitive.CheckboxItem>
    )
  },
)

export interface ContextMenuRadioItemProps extends ComponentPropsWithoutRef<typeof ContextMenuPrimitive.RadioItem>, MenuSelectableItemProps {}

export const ContextMenuRadioItem = forwardRef<ComponentRef<typeof ContextMenuPrimitive.RadioItem>, ContextMenuRadioItemProps>(
  function ContextMenuRadioItem({ className, icon, shortcut, description, multiline, destructive, children, ...props }, ref) {
    return (
      <ContextMenuPrimitive.RadioItem
        ref={ref}
        data-destructive={destructive || undefined}
        data-multiline={multiline || undefined}
        className={cn(menuStyles.item, className)}
        {...stillWhileClosing(props)}
      >
        <span className={menuStyles.indicator}>
          <ContextMenuPrimitive.ItemIndicator>
            <IconCheck />
          </ContextMenuPrimitive.ItemIndicator>
        </span>
        <MenuItemBody icon={icon} shortcut={shortcut} description={description} multiline={multiline}>
          {children}
        </MenuItemBody>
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
        {...stillWhileClosing(props)}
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
  const container = usePortalContainer()
  return (
    <EscapeLayer>
      {(layer) => (
        <ContextMenuPrimitive.Portal container={container}>
          <ContextMenuPrimitive.SubContent
            ref={ref}
            sideOffset={sideOffset}
            alignOffset={alignOffset}
            collisionPadding={collisionPadding}
            {...props}
            {...layer}
            className={cn(
              menuStyles.content,
              "max-h-[min(288px,var(--radix-context-menu-content-available-height))]",
              "data-[state=closed]:animate-pop-out",
              className,
            )}
          />
        </ContextMenuPrimitive.Portal>
      )}
    </EscapeLayer>
  )
})

import * as PopoverPrimitive from "@radix-ui/react-popover"
import { forwardRef, type ComponentPropsWithoutRef, type ComponentRef } from "react"
import { cn } from "@ftai/design-system"

/*
 * 弹出层：承载比菜单更自由的内容（筛选条件、简短表单、详情卡）。
 * 动效与下拉菜单相同：从触发点长出来，位移 4px + 从 96% 放大，160ms ease-enter；退场只淡出 100ms。
 * 默认宽 320px，内容决定高度；宽度不够时收窄到视口可用宽度。
 */

export const Popover = PopoverPrimitive.Root
export const PopoverTrigger = PopoverPrimitive.Trigger
export const PopoverAnchor = PopoverPrimitive.Anchor
export const PopoverClose = PopoverPrimitive.Close

export const PopoverContent = forwardRef<
  ComponentRef<typeof PopoverPrimitive.Content>,
  ComponentPropsWithoutRef<typeof PopoverPrimitive.Content>
>(function PopoverContent({ className, sideOffset = 6, collisionPadding = 8, ...props }, ref) {
  return (
    <PopoverPrimitive.Portal>
      <PopoverPrimitive.Content
        ref={ref}
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        className={cn(
          "z-(--z-overlay) w-80 max-w-(--radix-popover-content-available-width) rounded-lg bg-popover p-3 text-popover-foreground shadow-overlay outline-none",
          "origin-(--radix-popover-content-transform-origin) pop-from-side",
          "data-[state=open]:animate-pop-in data-[state=closed]:animate-pop-out",
          className,
        )}
        {...props}
      />
    </PopoverPrimitive.Portal>
  )
})

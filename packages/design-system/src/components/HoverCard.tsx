import * as HoverCardPrimitive from "@radix-ui/react-hover-card"
import { forwardRef, type ComponentPropsWithoutRef, type ComponentRef } from "react"
import { cn } from "../lib/cn"
import { EscapeLayer } from "../lib/escape-layer"
import { usePortalContainer } from "../lib/portal-container"

/*
 * 悬停卡片：指针停在触发元素上时浮出的预览（链接、人员、改动摘要），可以移进卡片里阅读或点击。
 * 外观与动效同弹出层（Popover）：从触发点长出来，160ms ease-enter，退场只淡出；默认宽 256px、内边距 12px，个别卡片由调用方覆盖。
 * 只给鼠标用户的补充信息，同样的内容要有别的入口，读屏与键盘用户不依赖它。
 */

export const HoverCard = HoverCardPrimitive.Root
export const HoverCardTrigger = HoverCardPrimitive.Trigger

export const HoverCardContent = forwardRef<
  ComponentRef<typeof HoverCardPrimitive.Content>,
  Omit<ComponentPropsWithoutRef<typeof HoverCardPrimitive.Content>, "asChild" | "forceMount">
>(function HoverCardContent({ className, sideOffset = 6, collisionPadding = 8, ...props }, ref) {
  const container = usePortalContainer()
  return (
    <EscapeLayer>
      {(layer) => (
        <HoverCardPrimitive.Portal container={container}>
          <HoverCardPrimitive.Content
            ref={ref}
            sideOffset={sideOffset}
            collisionPadding={collisionPadding}
            {...props}
            {...layer}
            className={cn(
              "window-no-drag-clip z-(--z-overlay) w-64 rounded-lg bg-popover p-3 text-control text-popover-foreground shadow-overlay outline-none",
              "origin-(--radix-hover-card-content-transform-origin) pop-from-side",
              "data-[state=open]:animate-pop-in data-[state=closed]:animate-pop-out",
              className,
            )}
          />
        </HoverCardPrimitive.Portal>
      )}
    </EscapeLayer>
  )
})

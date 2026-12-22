import { forwardRef, type ComponentPropsWithoutRef, type ComponentRef } from 'react'
import * as Primitive from '@radix-ui/react-hover-card'
import { cn } from '@/lib/utils'
import { EscapeLayer } from './EscapeLayer'
import { usePortalContainer } from './PortalContainer'
export const HoverCard = Primitive.Root

/*
 * 放在菜单项上时只认焦点、不认指针进入。菜单里指针移到哪一项焦点就跟到哪一项，一次悬停会先后触发 pointerenter 与 focus；
 * Radix 两次都起一个打开计时，后一个覆盖前一个的引用，前一个就撤不掉：指针早已离开，0.7 秒后卡片照样弹出，
 * 而且再也收不到关闭，一路划过去会叠出一串卡片。焦点已经跟着指针走，所以菜单里跳过 pointerenter 即可，
 * 离开时焦点移回菜单（blur）照常关闭。
 */
export const HoverCardTrigger = forwardRef<
  ComponentRef<typeof Primitive.Trigger>,
  ComponentPropsWithoutRef<typeof Primitive.Trigger>
>(function HoverCardTrigger({ onPointerEnter, ...props }, ref) {
  return (
    <Primitive.Trigger
      ref={ref}
      {...props}
      onPointerEnter={(event) => {
        onPointerEnter?.(event)
        if (event.currentTarget.closest('[role="menu"]')) event.preventDefault()
      }}
    />
  )
})
/**
 * 统一材质、尺寸与开合动画；个别卡片的宽度与内边距由调用方覆盖。
 * 默认是毛玻璃；盖在列表和卡片上的传 solid：实心底不透出下面的字，描边让它在深色下与同色的卡片分得开。
 */
export const HoverCardContent = forwardRef<
  HTMLDivElement,
  ComponentPropsWithoutRef<typeof Primitive.Content> & { solid?: boolean }
>(function HoverCardContent({ className, solid = false, sideOffset = 6, ...props }, ref) {
  const container = usePortalContainer()
  return (
    <EscapeLayer>{revision => <Primitive.Portal container={container}>
      <Primitive.Content
        ref={ref}
        sideOffset={sideOffset}
        collisionPadding={8}
        {...props}
        data-react-escape-layer=""
        data-react-escape-revision={revision}
        className={cn(
          solid ? 'border border-border-heavy bg-popover shadow-popover' : 'surface-card glass-panel',
          'window-no-drag-clip z-50 w-64 rounded-lg p-3 text-sm text-popover-foreground outline-none animate-in fade-in-0 zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 motion-reduce:animate-none',
          className
        )}
      />
    </Primitive.Portal>}</EscapeLayer>
  )
})

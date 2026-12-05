import { forwardRef, type ComponentPropsWithoutRef } from 'react'
import * as Primitive from '@radix-ui/react-hover-card'
import { cn } from '@ftai/design-system'
import { EscapeLayer } from './EscapeLayer'
import { usePortalContainer } from './PortalContainer'
export const HoverCard = Primitive.Root
export const HoverCardTrigger = Primitive.Trigger
// 统一材质、尺寸与开合动画；个别卡片的宽度与内边距由调用方覆盖。
export const HoverCardContent = forwardRef<
  HTMLDivElement,
  ComponentPropsWithoutRef<typeof Primitive.Content>
>(function HoverCardContent({ className, sideOffset = 6, ...props }, ref) {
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
          'surface-card glass-panel z-50 w-64 rounded-lg p-3 text-sm text-popover-foreground outline-none animate-in fade-in-0 zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2',
          className
        )}
      />
    </Primitive.Portal>}</EscapeLayer>
  )
})

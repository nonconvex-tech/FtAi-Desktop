import { forwardRef, type ComponentPropsWithoutRef } from 'react'
import * as Primitive from '@radix-ui/react-popover'
import { cn } from '@ftai/design-system'
import { EscapeLayer } from './EscapeLayer'
import { usePortalContainer } from './PortalContainer'

export const Popover = Primitive.Root
export const PopoverAnchor = Primitive.Anchor
export const PopoverTrigger = Primitive.Trigger
export const PopoverContent = forwardRef<HTMLDivElement, ComponentPropsWithoutRef<typeof Primitive.Content>>(
  function PopoverContent({ className, sideOffset = 8, ...props }, ref) {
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
          // 弹层常压在侧栏、标题栏这些拖窗区域上，不退出拖窗时点击在系统层就被当成拖窗吞掉（同 Dialog）
          className={cn(
            'window-no-drag-clip popover-card z-50 rounded-md p-3 text-popover-foreground outline-none data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 motion-reduce:animate-none',
            className,
          )}
        />
      </Primitive.Portal>}</EscapeLayer>
    )
  },
)

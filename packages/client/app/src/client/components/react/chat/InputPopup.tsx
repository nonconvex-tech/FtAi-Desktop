import { useState, type ComponentPropsWithoutRef, type RefObject } from 'react'
import * as Primitive from '@radix-ui/react-popover'
import { cn } from '@/lib/utils'
import { EscapeLayer } from '../ui/EscapeLayer'
import { usePortalContainer } from '../ui/PortalContainer'

/** 上方矮于这个高度（约五行）、下方又更宽敞时放到下方。 */
const MIN_ROOM = 160
const keep = (event: Event) => event.preventDefault()

/**
 * 贴着输入框或编辑卡弹出的面板，联想菜单与 `/mcp` 状态共用。焦点一直留在编辑区，点外面不收起，开合由使用方决定；Esc 收起。
 * 高度只用对话区里剩下的地方，不会伸到标题栏底下。放哪一边在打开时定下，候选变多变少时不来回跳。
 */
export function InputPopup({ anchor, onClose, className, ...props }: Omit<ComponentPropsWithoutRef<typeof Primitive.Content>, 'side'> & {
  anchor: RefObject<HTMLElement>
  onClose(): void
}) {
  const container = usePortalContainer()
  const [{ pane, side }] = useState(() => {
    const pane = anchor.current?.closest('[data-chat-pane]') ?? null, box = anchor.current?.getBoundingClientRect(), area = pane?.getBoundingClientRect()
    const above = box && area ? box.top - area.top : Infinity, below = box && area ? area.bottom - box.bottom : 0
    return { pane, side: above < MIN_ROOM && below > above ? 'bottom' as const : 'top' as const }
  })
  return (
    <Primitive.Root open onOpenChange={(open) => { if (!open) onClose() }}>
      <Primitive.Anchor virtualRef={anchor} />
      <EscapeLayer>{(revision) => (
        <Primitive.Portal container={container}>
          <Primitive.Content
            side={side}
            align="start"
            sideOffset={8}
            avoidCollisions={false}
            collisionBoundary={pane}
            collisionPadding={8}
            onOpenAutoFocus={keep}
            onCloseAutoFocus={keep}
            onInteractOutside={keep}
            // 按下不夺走编辑区焦点，点候选时菜单不会因失焦先关掉
            onMouseDown={(event) => event.preventDefault()}
            {...props}
            data-react-escape-layer=""
            data-react-escape-revision={revision}
            className={cn('react-input-popup glass-panel window-no-drag-clip', className)}
          />
        </Primitive.Portal>
      )}</EscapeLayer>
    </Primitive.Root>
  )
}

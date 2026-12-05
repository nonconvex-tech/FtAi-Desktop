import type { PointerEvent, PointerEventHandler } from "react"

function ignoreWhileClosing(event: PointerEvent<HTMLDivElement>) {
  if (event.currentTarget.closest('[role="menu"]')?.getAttribute("data-state") === "closed") event.preventDefault()
}

/**
 * 关闭动画期间菜单还挂着，Radix 仍会在指针移动时把焦点移到菜单项、离开时移回菜单，
 * 抢走菜单项动作刚交出去的焦点（如新打开的输入框），焦点随菜单卸载落到 body。
 * 默认行为被阻止时 Radix 跳过这些处理，所以这段时间只让事件经过、不动焦点。
 */
export function stillWhileClosing<P extends { onPointerMove?: PointerEventHandler<HTMLDivElement>; onPointerLeave?: PointerEventHandler<HTMLDivElement> }>(
  props: P,
): P {
  return {
    ...props,
    onPointerMove(event) {
      ignoreWhileClosing(event)
      props.onPointerMove?.(event)
    },
    onPointerLeave(event) {
      ignoreWhileClosing(event)
      props.onPointerLeave?.(event)
    },
  }
}

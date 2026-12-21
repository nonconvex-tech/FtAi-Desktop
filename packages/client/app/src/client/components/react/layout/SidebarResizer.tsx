import { useLayoutEffect, useRef, type PointerEvent } from 'react'
import { useStore } from 'zustand'
import { NAVIGATION_SIDEBAR_MIN_WIDTH, navigationSidebarWidthLimitFor } from '@/lib/app-layout'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import type { ShellLayout } from '@/stores/react/shell-layout'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'

export function SidebarResizer({ layout }: { layout: ShellLayout }) {
  const state = useStore(layout.store), { t } = useCoreMessages()
  const pointer = useRef<number>(), element = useRef<HTMLDivElement>(null)
  function finish() {
    const id = pointer.current; pointer.current = undefined
    if (id !== undefined && element.current?.hasPointerCapture?.(id)) element.current.releasePointerCapture(id)
    layout.finishResize(); document.body.classList.remove('sidebar-resizing')
  }
  // 只处理发起拖动的那根指针；其余指针事件与已结束的拖动一律忽略。
  const owns = (event: PointerEvent<HTMLDivElement>) => pointer.current === event.pointerId
  const expanded = state.available && state.open
  useLayoutEffect(() => () => finish(), [layout, expanded])
  if (!expanded) return null
  const widthLimit = navigationSidebarWidthLimitFor(state.rootWidth),
    width = Math.min(state.preferredWidth, widthLimit)
  // 热区 8px：侧栏内侧只占 2px，其余 6px 在分界线外侧。侧栏列表的滚动条贴着右缘，内侧占多了会盖住它、拖不到。
  // 指示线仍落在分界线上（距热区左缘 2px）。
  return <Tooltip><TooltipTrigger asChild><div ref={element} role="separator" tabIndex={0} aria-label={t('sidebar.resize')} aria-orientation="vertical" aria-valuemin={NAVIGATION_SIDEBAR_MIN_WIDTH} aria-valuemax={widthLimit} aria-valuenow={width}
    className="react-shell-sidebar-resizer window-no-drag group absolute inset-y-0 z-40 flex w-2 -translate-x-0.5 touch-none cursor-col-resize items-center focus-ring" style={{ left: width }}
    onPointerDown={event => { if (event.button === 0 && layout.beginResize(event.clientX)) { event.preventDefault(); pointer.current = event.pointerId; event.currentTarget.setPointerCapture?.(event.pointerId); document.body.classList.add('sidebar-resizing') } }}
    onPointerMove={event => { if (owns(event) && !layout.resize(event.clientX)) finish() }}
    onPointerUp={event => { if (owns(event)) finish() }} onPointerCancel={event => { if (owns(event)) finish() }} onLostPointerCapture={event => { if (owns(event)) finish() }}
    onKeyDown={event => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
      event.preventDefault()
      layout.nudge((event.key === 'ArrowLeft' ? -1 : 1) * (event.shiftKey ? 20 : 5))
    }}>
    <div className="sidebar-resize-indicator pointer-events-none ms-[1.5px] h-full w-px bg-gradient-to-b from-transparent via-foreground/25 to-transparent opacity-0 group-hover:opacity-100 group-active:opacity-100 group-focus-visible:opacity-100" />
  </div></TooltipTrigger><TooltipContent side="right">{t('sidebar.resize')}</TooltipContent></Tooltip>
}

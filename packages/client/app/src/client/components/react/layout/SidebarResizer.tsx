import { useLayoutEffect, useRef } from 'react'
import { useStore } from 'zustand'
import { NAVIGATION_SIDEBAR_MIN_WIDTH } from '@/lib/app-layout'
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
  const expanded = state.available && state.open
  useLayoutEffect(() => () => finish(), [layout, expanded])
  if (!expanded) return null
  return <Tooltip><TooltipTrigger asChild><div ref={element} role="separator" tabIndex={0} aria-label={t('sidebar.resize')} aria-orientation="vertical" aria-valuemin={NAVIGATION_SIDEBAR_MIN_WIDTH} aria-valuemax={state.widthLimit} aria-valuenow={layout.width()}
    className="react-shell-sidebar-resizer window-no-drag group absolute inset-y-0 z-40 flex w-3 -translate-x-1/2 touch-none cursor-col-resize items-center justify-center soft-ring focus-visible:soft-ring-active" style={{ left: layout.width() }}
    onPointerDown={event => { if (event.button === 0 && layout.beginResize(event.clientX)) { event.preventDefault(); pointer.current = event.pointerId; event.currentTarget.setPointerCapture?.(event.pointerId); document.body.classList.add('sidebar-resizing') } }}
    onPointerMove={event => { if (pointer.current === event.pointerId && !layout.resize(event.clientX)) finish() }}
    onPointerUp={event => { if (pointer.current === event.pointerId) finish() }} onPointerCancel={event => { if (pointer.current === event.pointerId) finish() }} onLostPointerCapture={event => { if (pointer.current === event.pointerId) finish() }}
    onKeyDown={event => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
      event.preventDefault()
      if (layout.beginResize(0)) { layout.resize((event.key === 'ArrowLeft' ? -1 : 1) * (event.shiftKey ? 20 : 5)); layout.finishResize() }
    }}>
    <div className="sidebar-resize-indicator pointer-events-none h-full w-px bg-gradient-to-b from-transparent via-foreground/25 to-transparent opacity-0 group-hover:opacity-100 group-active:opacity-100 group-focus-visible:opacity-100" />
  </div></TooltipTrigger><TooltipContent side="right">{t('sidebar.resize')}</TooltipContent></Tooltip>
}

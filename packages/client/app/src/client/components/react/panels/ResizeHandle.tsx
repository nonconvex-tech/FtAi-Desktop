import { memo, useEffect, useRef, useState, type PointerEvent } from 'react'
import { createPortal } from 'react-dom'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { usePanelSplit } from '@/composables/react/usePanelSplit'
import { useShell } from '@/composables/react/useShell'
import { CHANGE_PANEL_SNAP_WIDTH, resolveChangePanelDrag } from '@/lib/app-layout'
import { panelWidth } from '@/stores/react/panel-state'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'

/** 右栏把手挂到 body 以压在常驻内容层与 webview 之上，只叠加交互高亮，不接收键盘焦点。 */
export const ResizeHandle = memo(function ResizeHandle() {
  const { panels } = useShell(),
    app = useApplication(),
    { t } = useCoreMessages(),
    node = useRef<HTMLDivElement>(null),
    drag = useRef<{
      id: number
      start: number
      size: number
      /** 拖动开始时的工作区宽度：拖动中右栏开合、进出完整视图不改变吸附的判据（照 Codex）。 */
      workspace: number
      /** 最近一次指针给出的、没夹进范围的宽度，松手时决定写不写偏好。 */
      last: number
    } | null>(null),
    [dragging, setDragging] = useState(false)
  usePanelSplit((split) => {
    const { left, top, width, height } = panels.store.getState()
    // 拖到收起了右栏时把手停在右缘，还能拖回来
    Object.assign(node.current!.style, { left: `${left + (split?.at ?? width)}px`, top: `${top}px`, height: `${height}px` })
  })
  const finish = () => {
    const d = drag.current
    if (!d) return
    drag.current = null
    setDragging(false)
    document.body.classList.remove('change-sidebar-resizing')
    app.browserRuntime.blockInteraction(false)
    panels.setResizing(false)
    // 照 Codex：松手时不足 160（收起了）或在完整视图里，不写偏好；其余写下拖动中实时更新的比例。
    if (d.last >= CHANGE_PANEL_SNAP_WIDTH && !panels.view().full)
      panels.setRatio(panels.store.getState().ratio)
  }
  useEffect(
    () => () => {
      if (!drag.current) return
      drag.current = null
      panels.setResizing(false)
      document.body.classList.remove('change-sidebar-resizing')
      app.browserRuntime.blockInteraction(false)
    },
    [app, panels]
  )
  const move = (e: PointerEvent) => {
    const d = drag.current
    if (!d || d.id !== e.pointerId || d.workspace <= 0) return
    // 指针给出的宽度不夹进范围，不足 160 收起、拖回来展开，拖过最宽吸附成完整视图；
    // 其余情况实时换成比例，松手时 `finish` 才写偏好。
    d.last = d.size + (d.start - e.clientX)
    const result = resolveChangePanelDrag(d.last, d.workspace, panels.current().sideActive != null)
    panels.setSideOpen(result.open)
    if (result.open) panels.setFullView(result.fullView)
    if (result.ratio !== null) panels.setRatio(result.ratio, false)
  }
  const pointer = {
    onPointerDown: (e: PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return
      e.preventDefault()
      const state = panels.store.getState(),
        size = panelWidth(state)
      drag.current = { id: e.pointerId, start: e.clientX, size, workspace: state.width, last: size }
      panels.setResizing(true)
      e.currentTarget.setPointerCapture?.(e.pointerId)
      setDragging(true)
      document.body.classList.add('change-sidebar-resizing')
      app.browserRuntime.blockInteraction(true)
    },
    onPointerMove: move,
    onPointerUp: (e: PointerEvent<HTMLDivElement>) => {
      if (drag.current?.id === e.pointerId) {
        finish()
        if (e.currentTarget.hasPointerCapture?.(e.pointerId))
          e.currentTarget.releasePointerCapture(e.pointerId)
      }
    },
    onPointerCancel: finish,
    onLostPointerCapture: finish
  }
  const label = t('changes.panel.resize')
  return createPortal(
    <Tooltip>
      <TooltipTrigger asChild>
        <div
          ref={node}
          role="separator"
          aria-orientation="vertical"
          aria-label={label}
          data-variant="workspace"
          data-dragging={dragging}
          className="react-panel-resize-handle change-sidebar-resize-handle fixed z-45 w-2 touch-none cursor-col-resize"
          {...pointer}
        >
          <div aria-hidden className="col-resize-accent pointer-events-none absolute inset-y-0 left-0 w-px" />
        </div>
      </TooltipTrigger>
      <TooltipContent side="left">{label}</TooltipContent>
    </Tooltip>,
    document.body
  )
})

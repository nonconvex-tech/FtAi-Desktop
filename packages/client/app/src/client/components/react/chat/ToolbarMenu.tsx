import { useLayoutEffect, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '../ui/DropdownMenu'

export interface ToolbarMenuEvents {
  /** 菜单打开、收起；开着时整条工具条被审批卡换掉也会报一次收起。 */
  onOpenChange(open: boolean): void
}

/** 工具条上的一个下拉菜单：自己管开合和收起后的焦点，菜单内容只在打开时挂载。 */
export function ToolbarMenu({ trigger, label, align = 'start', className, onOpenChange, children }: ToolbarMenuEvents & {
  trigger: ReactElement
  label?: string
  align?: 'start' | 'end'
  className: string
  children: ReactNode | ((close: () => void) => ReactNode)
}) {
  const [open, setOpen] = useState(false)
  // 用户点回编辑区时记下它，收起后把焦点还过去
  const returnTo = useRef<HTMLElement | null>(null)
  const report = useRef(onOpenChange)
  report.current = onOpenChange
  useLayoutEffect(() => {
    if (!open) return
    returnTo.current = null
    report.current(true)
    return () => report.current(false)
  }, [open])
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
      <DropdownMenuContent
        side="top"
        align={align}
        className={className}
        aria-label={label}
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          if (returnTo.current?.isConnected) {
            returnTo.current.focus({ preventScroll: true })
            return
          }
          // 工具条控件用完不留焦点，但不能夺走用户刚移回编辑区或其他页面的焦点
          const active = document.activeElement
          if (active instanceof HTMLElement && active.closest('[data-composer]') && !active.matches('[data-composer-editor]')) active.blur()
        }}
        onFocusOutside={(event) => {
          const target = event.detail.originalEvent.target
          if (!(target instanceof HTMLElement) || !target.matches('[data-composer-editor]')) return
          // 先让菜单收起，再回到编辑区，避免被它的焦点约束拉回
          returnTo.current = target
          setOpen(false)
        }}
      >
        {typeof children === 'function' ? children(() => setOpen(false)) : children}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

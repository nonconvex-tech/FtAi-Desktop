import { useRef, useState, type FocusEvent, type PointerEvent, type RefObject } from 'react'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'

interface LinkBox { href: string; left: number; top: number; width: number; height: number }

/** 悬停或聚焦时取最近的资源链接；标了 data-resource-link-ignore 的批注标记不算链接。 */
function resourceLinkAt(target: EventTarget | null): HTMLElement | null {
  const element =
    target instanceof Element ? target : target instanceof Node ? target.parentElement : null
  if (element?.closest('[data-resource-link-ignore]')) return null
  return element?.closest<HTMLElement>('[data-resource-href]') ?? null
}

/**
 * contenteditable 编辑区里资源链接的网址提示（主输入框与编辑卡共用）：悬停与聚焦各记一份，任一仍在链接上就继续显示。
 * @param container - 提示的定位参照，须是 `position: relative` 的编辑区外层。
 */
export function useEditorLinkTooltip(container: RefObject<HTMLElement | null>) {
  const hovered = useRef<HTMLElement | null>(null),
    focused = useRef<HTMLElement | null>(null)
  const [link, setLink] = useState<LinkBox | null>(null)
  function sync() {
    const anchor = hovered.current ?? focused.current,
      href = anchor?.dataset.resourceHref,
      box = container.current?.getBoundingClientRect()
    if (!anchor || !href || !box) {
      setLink(null)
      return
    }
    // 提示锚在容器内一个与链接等大的占位上：滚动或改写正文时由 Tooltip 自行收起。
    const rect = anchor.getBoundingClientRect()
    setLink({ href, left: rect.left - box.left, top: rect.top - box.top, width: rect.width, height: rect.height })
  }
  function enter(event: PointerEvent | FocusEvent, slot: typeof hovered) {
    const anchor = resourceLinkAt(event.target)
    if (!anchor) {
      // 批注标记可能物理嵌在链接里：移入时撤掉链接提示，避免两个浮层并存。
      if (event.target instanceof Element && event.target.closest('[data-resource-link-ignore]')) {
        slot.current = null
        sync()
      }
      return
    }
    slot.current = anchor
    sync()
  }
  function leave(event: PointerEvent | FocusEvent, slot: typeof hovered) {
    const anchor = slot.current
    if (!anchor) return
    if (event.relatedTarget instanceof Node && anchor.contains(event.relatedTarget)) return
    slot.current = null
    sync()
  }
  function clear() {
    hovered.current = null
    focused.current = null
    setLink(null)
  }
  return {
    link,
    clear,
    onPointerOver: (event: PointerEvent) => enter(event, hovered),
    onPointerOut: (event: PointerEvent) => leave(event, hovered),
    onFocus: (event: FocusEvent) => enter(event, focused),
    onBlur: (event: FocusEvent) => leave(event, focused),
  }
}

/** 网址提示本体：容器内一个与链接等大、不接收指针的占位做触发器。 */
export function EditorLinkTooltip({ link, onClose }: { link: LinkBox | null; onClose(): void }) {
  return (
    <Tooltip open={!!link} onOpenChange={(open) => { if (!open) onClose() }}>
      <TooltipTrigger asChild>
        <span
          aria-hidden="true"
          tabIndex={-1}
          className="pointer-events-none absolute"
          style={link ? { left: link.left, top: link.top, width: link.width, height: link.height } : { display: 'none' }}
        />
      </TooltipTrigger>
      <TooltipContent side="top" className="max-w-80 break-all">{link?.href}</TooltipContent>
    </Tooltip>
  )
}

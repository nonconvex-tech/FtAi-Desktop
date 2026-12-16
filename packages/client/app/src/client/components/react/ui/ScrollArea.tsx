import {
  forwardRef,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type HTMLAttributes,
  type PointerEvent,
  type Ref,
  type UIEventHandler,
} from 'react'
import { cn } from '@/lib/utils'

export interface ScrollAreaProps extends Omit<HTMLAttributes<HTMLDivElement>, 'onScroll'> {
  /** 落在滚动视口上的 class，如焦点环、横向溢出。 */
  viewportClassName?: string
  /** 滚动视口元素；需要读写滚动位置或观察尺寸时使用。 */
  viewportRef?: Ref<HTMLDivElement>
  onScroll?: UIEventHandler<HTMLDivElement>
  /** 画覆盖式滚动条的方向，默认只有纵向；没有滚动条的方向不滚动（与 reka 相同）。 */
  scrollbars?: 'vertical' | 'horizontal' | 'both'
}

/** 指针离开后滚动条保留的时长，与 reka ScrollAreaRoot 的 scrollHideDelay 默认值相同。 */
const HIDE_DELAY_MS = 600

interface Sizes { content: number; viewport: number; bar: number; start: number; end: number }

// 以下三个换算与 reka ScrollArea 的 utils 相同：thumb 至少 18px，位置在可滚动范围与轨道之间线性映射。
function thumbSize(sizes: Sizes) {
  const ratio = sizes.content ? sizes.viewport / sizes.content : 0
  return Math.max((sizes.bar - sizes.start - sizes.end) * ratio, 18)
}
function thumbOffset(scroll: number, sizes: Sizes) {
  const maxScroll = sizes.content - sizes.viewport
  const maxThumb = sizes.bar - sizes.start - sizes.end - thumbSize(sizes)
  return maxScroll > 0 ? (Math.min(Math.max(scroll, 0), maxScroll) / maxScroll) * maxThumb : 0
}
function scrollFromPointer(pointer: number, grab: number, sizes: Sizes) {
  const size = thumbSize(sizes), offset = grab || size / 2
  const min = sizes.start + offset, max = sizes.bar - sizes.end - (size - offset)
  return max === min ? 0 : ((pointer - min) / (max - min)) * (sizes.content - sizes.viewport)
}

function assignRef<T>(ref: Ref<T> | undefined, value: T) {
  if (typeof ref === 'function') ref(value)
  else if (ref) (ref as { current: T }).current = value
}

/**
 * 覆盖式滚动条（同 reka ScrollArea 的 type="hover"）：原生滚动条隐藏，
 * 轨道浮在内容上、不占布局宽度，指针进入区域且该方向溢出时显示，离开 600ms 后隐藏。
 * 滚动仍由浏览器原生处理（滚轮、键盘、触控板），这里只画滚动条并处理拖动 thumb 与点击轨道。
 */
export const ScrollArea = forwardRef<HTMLDivElement, ScrollAreaProps>(function ScrollArea(
  { className, viewportClassName, viewportRef, onScroll, scrollbars = 'vertical', children, onPointerEnter, onPointerLeave, ...props },
  ref,
) {
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null)
  const [content, setContent] = useState<HTMLDivElement | null>(null)
  const [hovered, setHovered] = useState(false)
  const [overflow, setOverflow] = useState({ x: false, y: false })
  const hideTimer = useRef<ReturnType<typeof setTimeout>>()
  const x = scrollbars !== 'vertical', y = scrollbars !== 'horizontal'
  useEffect(() => () => clearTimeout(hideTimer.current), [])
  const bindViewport = useCallback((node: HTMLDivElement | null) => {
    setViewport(node)
    assignRef(viewportRef, node)
  }, [viewportRef])
  // 视口或内容尺寸变化时重新判断两个方向是否溢出，溢出的方向才渲染滚动条。
  useLayoutEffect(() => {
    if (!viewport) return
    const measure = () => setOverflow(previous => {
      const next = { x: viewport.offsetWidth < viewport.scrollWidth, y: viewport.offsetHeight < viewport.scrollHeight }
      return next.x === previous.x && next.y === previous.y ? previous : next
    })
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(viewport)
    if (content) observer.observe(content)
    return () => observer.disconnect()
  }, [viewport, content])
  const showX = x && hovered && overflow.x, showY = y && hovered && overflow.y
  return (
    <div
      {...props}
      ref={ref}
      // isolate 把内部滚动条的 z-index 限制在本组件内，不与外部弹层竞争层叠顺序。
      className={cn('relative isolate overflow-hidden', className)}
      onPointerEnter={(event) => {
        onPointerEnter?.(event)
        clearTimeout(hideTimer.current)
        setHovered(true)
      }}
      onPointerLeave={(event) => {
        onPointerLeave?.(event)
        clearTimeout(hideTimer.current)
        hideTimer.current = setTimeout(() => setHovered(false), HIDE_DELAY_MS)
      }}
    >
      <div
        ref={bindViewport}
        data-scroll-area-viewport=""
        // reka 的视口可聚焦，键盘用户能直接滚动区域；容器本身不画浏览器默认焦点外框。
        tabIndex={0}
        // isolate 收敛视口内 sticky 表头/固定列等高 z-index 元素，避免它们盖住覆盖式滚动条。
        className={cn('isolate h-full w-full rounded-[inherit] outline-none', viewportClassName)}
        style={{ overflowX: x ? 'scroll' : 'hidden', overflowY: y ? 'scroll' : 'hidden' }}
        onScroll={onScroll}
      >
        <div ref={setContent} style={{ minWidth: x ? 'fit-content' : undefined }}>{children}</div>
      </div>
      {showY && viewport && <ScrollBar orientation="vertical" viewport={viewport} />}
      {showX && viewport && <ScrollBar orientation="horizontal" viewport={viewport} corner={showY} />}
    </div>
  )
})

function ScrollBar({ orientation, viewport, corner = false }: { orientation: 'vertical' | 'horizontal'; viewport: HTMLDivElement; corner?: boolean }) {
  const vertical = orientation === 'vertical'
  const bar = useRef<HTMLDivElement>(null), thumb = useRef<HTMLDivElement>(null)
  const [sizes, setSizes] = useState<Sizes | null>(null)
  const sizesRef = useRef<Sizes | null>(null)
  // 拖动时指针按在 thumb 上的位置（距 thumb 起点），点轨道时为 0，按 thumb 中心对齐。
  const grab = useRef(0)
  const dragging = useRef<{ rect: DOMRect; userSelect: string } | null>(null)
  const place = useCallback(() => {
    const current = sizesRef.current
    if (!current || !thumb.current) return
    const offset = thumbOffset(vertical ? viewport.scrollTop : viewport.scrollLeft, current)
    thumb.current.style.transform = vertical ? `translate3d(0, ${offset}px, 0)` : `translate3d(${offset}px, 0, 0)`
  }, [vertical, viewport])
  // 轨道、视口或内容尺寸变化时重算 thumb 尺寸；滚动只改 transform，不触发重渲染。
  useLayoutEffect(() => {
    const element = bar.current
    if (!element) return
    const measure = () => {
      const style = getComputedStyle(element)
      const next: Sizes = vertical
        ? { content: viewport.scrollHeight, viewport: viewport.offsetHeight, bar: element.clientHeight, start: parseInt(style.paddingTop, 10) || 0, end: parseInt(style.paddingBottom, 10) || 0 }
        : { content: viewport.scrollWidth, viewport: viewport.offsetWidth, bar: element.clientWidth, start: parseInt(style.paddingLeft, 10) || 0, end: parseInt(style.paddingRight, 10) || 0 }
      sizesRef.current = next
      setSizes(previous => previous && Object.keys(next).every(key => previous[key as keyof Sizes] === next[key as keyof Sizes]) ? previous : next)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    observer.observe(viewport)
    if (viewport.firstElementChild) observer.observe(viewport.firstElementChild)
    viewport.addEventListener('scroll', place, { passive: true })
    return () => {
      observer.disconnect()
      viewport.removeEventListener('scroll', place)
    }
  }, [vertical, viewport, place])
  useLayoutEffect(place, [sizes, place])
  // 滚动条不在视口内，滚轮落在轨道上时转给视口，未到边界时阻止页面跟着滚（reka handleWheelScroll）。
  useEffect(() => {
    const element = bar.current
    if (!element) return
    const wheel = (event: WheelEvent) => {
      const current = sizesRef.current
      if (!current) return
      const max = current.content - current.viewport
      const next = (vertical ? viewport.scrollTop + event.deltaY : viewport.scrollLeft + event.deltaX)
      if (vertical) viewport.scrollTop = next
      else viewport.scrollLeft = next
      if (next > 0 && next < max) event.preventDefault()
    }
    element.addEventListener('wheel', wheel, { passive: false })
    return () => element.removeEventListener('wheel', wheel)
  }, [vertical, viewport])
  const dragTo = (event: PointerEvent<HTMLDivElement>) => {
    const current = sizesRef.current, drag = dragging.current
    if (!current || !drag) return
    const position = scrollFromPointer(vertical ? event.clientY - drag.rect.top : event.clientX - drag.rect.left, grab.current, current)
    if (vertical) viewport.scrollTop = position
    else viewport.scrollLeft = position
  }
  const ratio = sizes && sizes.content ? sizes.viewport / sizes.content : 0
  return (
    <div
      ref={bar}
      data-orientation={orientation}
      data-state="visible"
      className={cn(
        'absolute z-1 flex touch-none select-none transition-colors',
        // 横向条与纵向条同为 2.5（w-2.5 / right-2.5），两者相交时给纵向条让出一角。
        vertical ? 'right-0 top-0 h-full w-2.5 border-l border-l-transparent p-px' : cn('bottom-0 left-0 h-2.5 flex-col border-t border-t-transparent p-px', corner ? 'right-2.5' : 'right-0'),
      )}
      onPointerDown={(event) => {
        if (event.button !== 0) return
        event.currentTarget.setPointerCapture(event.pointerId)
        // 拖动期间禁用全局选区与平滑滚动，指针一动视口就跟到对应位置。
        dragging.current = { rect: event.currentTarget.getBoundingClientRect(), userSelect: document.body.style.userSelect }
        document.body.style.userSelect = 'none'
        viewport.style.scrollBehavior = 'auto'
        dragTo(event)
      }}
      onPointerMove={dragTo}
      onPointerUp={(event) => {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
        if (dragging.current) document.body.style.userSelect = dragging.current.userSelect
        viewport.style.scrollBehavior = ''
        dragging.current = null
        grab.current = 0
      }}
    >
      {sizes && ratio > 0 && ratio < 1 && (
        <div
          ref={thumb}
          data-state="visible"
          className="scroll-area-thumb relative flex-1 rounded-full bg-border-heavy"
          style={vertical ? { height: thumbSize(sizes) } : { width: thumbSize(sizes) }}
          onPointerDown={(event) => {
            const rect = event.currentTarget.getBoundingClientRect()
            grab.current = vertical ? event.clientY - rect.top : event.clientX - rect.left
          }}
        />
      )}
    </div>
  )
}

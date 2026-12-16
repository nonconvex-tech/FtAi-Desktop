import { memo, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { cn } from '@/lib/utils'

/** 滚动速度与最短时长：名字刚好溢出一点时也不要滚得太快。 */
const SCROLL_PX_PER_SECOND = 44
const MIN_SCROLL_SECONDS = 3.2

/**
 * 名称放不下时悬停单向循环滚动。是否溢出必须量出来：可见槽位随侧栏调宽、行尾操作显隐变化，所以监听槽位与文本两者的尺寸。
 * 循环距离 = 一份文本宽 + 轨道里两份文本之间的间距（样式表的 gap）。
 */
export const OverflowLabel = memo(function OverflowLabel({ text }: { text: string }) {
  const viewport = useRef<HTMLSpanElement>(null),
    track = useRef<HTMLSpanElement>(null),
    primary = useRef<HTMLSpanElement>(null)
  const [metrics, setMetrics] = useState({ overflowing: false, distance: 0 })

  useLayoutEffect(() => {
    const vp = viewport.current,
      tr = track.current,
      copy = primary.current
    if (!vp || !tr || !copy) return
    const measure = () => {
      const viewportWidth = vp.clientWidth,
        textWidth = copy.scrollWidth
      // 容器处于 display: none 隐藏态时尺寸为 0x0，保留已有溢出状态，避免切页清零回弹风暴。
      if (viewportWidth === 0 && textWidth === 0) return
      const overflowing = textWidth - viewportWidth > 1
      const distance = overflowing ? textWidth + (Number.parseFloat(getComputedStyle(tr).columnGap) || 0) : 0
      setMetrics((before) =>
        before.overflowing === overflowing && Math.abs(before.distance - distance) < 0.5 ? before : { overflowing, distance },
      )
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(vp)
    observer.observe(copy)
    return () => observer.disconnect()
  }, [text])

  return (
    <span
      ref={viewport}
      className={cn('sidebar-overflow-label', metrics.overflowing && 'is-overflowing')}
      style={
        {
          '--sidebar-label-scroll-offset': `${-metrics.distance}px`,
          '--sidebar-label-scroll-duration': `${Math.max(MIN_SCROLL_SECONDS, metrics.distance / SCROLL_PX_PER_SECOND)}s`,
        } as CSSProperties
      }
    >
      <span ref={track} className="sidebar-overflow-label-track">
        <span ref={primary} className="sidebar-overflow-label-copy">
          {text}
        </span>
        {metrics.overflowing && (
          <span aria-hidden className="sidebar-overflow-label-copy">
            {text}
          </span>
        )}
      </span>
    </span>
  )
})

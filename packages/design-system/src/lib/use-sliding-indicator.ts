import { useLayoutEffect, useState, type RefObject } from "react"

export interface IndicatorRect {
  x: number
  width: number
  /** 是否过渡到这个位置：只有切换选中项时为真 */
  animate: boolean
}

/**
 * 给滑块、指示条定位：测量容器里 data-value 等于 activeKey 的子元素（offsetLeft / offsetWidth，不受 transform 影响）。
 * - 首次落位不滑动，避免页面一打开滑块从最左边滑进来；之后切换选中项才滑动；
 * - 容器或各项尺寸变化（窗口缩放、字体加载、文案变化）直接落位；位置没变时保留原对象，
 *   不会因为 ResizeObserver 的首次回调把 animate 置假、打断正在进行的滑动。
 * 容器要是定位元素（relative），offsetLeft 才以它为基准。
 */
export function useSlidingIndicator(containerRef: RefObject<HTMLElement>, activeKey: string | undefined) {
  const [rect, setRect] = useState<IndicatorRect | null>(null)

  useLayoutEffect(() => {
    const container = containerRef.current
    if (!container) return
    const read = () => {
      const active =
        activeKey === undefined ? null : container.querySelector<HTMLElement>(`[data-value="${CSS.escape(activeKey)}"]`)
      return active && { x: active.offsetLeft, width: active.offsetWidth }
    }

    const next = read()
    setRect((prev) => next && { ...next, animate: prev !== null })

    const observer = new ResizeObserver(() => {
      const resized = read()
      setRect((prev) =>
        resized && prev && prev.x === resized.x && prev.width === resized.width ? prev : resized && { ...resized, animate: false },
      )
    })
    observer.observe(container)
    for (const item of container.querySelectorAll("[data-value]")) observer.observe(item)
    return () => observer.disconnect()
  }, [containerRef, activeKey])

  return rect
}

/** 滑块与指示条共用的滑动过渡：只动 transform 与 width；减少动态效果时 --duration-move 归零，直接落位 */
export const INDICATOR_MOTION = "transition-[transform,width] duration-(--duration-move) ease-move"

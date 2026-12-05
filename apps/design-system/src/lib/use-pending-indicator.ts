import { useEffect, useRef, useState } from "react"

/** 等待指示的节奏：短于 DELAY 的等待不显示，显示后至少保持 MIN_VISIBLE，避免一闪而过。 */
export const PENDING_DELAY_MS = 300
export const PENDING_MIN_VISIBLE_MS = 400

/**
 * 把「是否在等待」换成「是否该显示等待指示」。
 * - pending 变真后等 delay 才显示；期间结束则全程不显示（快操作不闪 spinner）。
 * - 一旦显示，至少保持 minVisible，再随 pending 一起消失。
 */
export function usePendingIndicator(pending: boolean, delay = PENDING_DELAY_MS, minVisible = PENDING_MIN_VISIBLE_MS) {
  const [visible, setVisible] = useState(false)
  const shownAt = useRef(0)

  useEffect(() => {
    if (pending) {
      if (visible) return
      const timer = window.setTimeout(() => {
        shownAt.current = performance.now()
        setVisible(true)
      }, delay)
      return () => window.clearTimeout(timer)
    }
    if (!visible) return
    const rest = Math.max(0, minVisible - (performance.now() - shownAt.current))
    const timer = window.setTimeout(() => setVisible(false), rest)
    return () => window.clearTimeout(timer)
  }, [pending, visible, delay, minVisible])

  return visible
}

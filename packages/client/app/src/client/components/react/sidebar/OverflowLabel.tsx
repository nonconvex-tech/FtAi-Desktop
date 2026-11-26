import { memo, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'

const DEFAULT_TRACK_GAP_PX = 16

const resizeCallbacks = new WeakMap<Element, () => void>()
let sharedObserver: ResizeObserver | null = null
let sharedObserverCtor: typeof ResizeObserver | null = null
let observedCount = 0

function observeResize(element: Element, callback: () => void): () => void {
  if (typeof ResizeObserver === 'undefined') return () => {}
  if (!sharedObserver || sharedObserverCtor !== ResizeObserver) {
    sharedObserver?.disconnect()
    sharedObserverCtor = ResizeObserver
    sharedObserver = new ResizeObserver((entries) => {
      const pending = new Set<() => void>()
      for (const entry of entries) {
        const fn = resizeCallbacks.get(entry.target)
        if (fn) pending.add(fn)
      }
      for (const fn of pending) fn()
    })
    observedCount = 0
  }
  const existed = resizeCallbacks.has(element)
  resizeCallbacks.set(element, callback)
  if (!existed) {
    observedCount += 1
    sharedObserver.observe(element)
  }
  const activeObserver = sharedObserver
  let active = true
  return () => {
    if (!active) return
    active = false
    if (resizeCallbacks.get(element) === callback) {
      resizeCallbacks.delete(element)
      if (activeObserver === sharedObserver) {
        activeObserver.unobserve?.(element)
        observedCount = Math.max(0, observedCount - 1)
        if (observedCount === 0) {
          activeObserver.disconnect()
          sharedObserver = null
          sharedObserverCtor = null
        }
      }
    }
  }
}

function readTrackGap(track: HTMLSpanElement | null): number {
  if (!track || typeof getComputedStyle !== 'function') return DEFAULT_TRACK_GAP_PX
  const raw = getComputedStyle(track).columnGap
  const parsed = Number.parseFloat(raw)
  if (Number.isFinite(parsed) && parsed > 0) return parsed
  const rootSize = Number.parseFloat(getComputedStyle(document.documentElement).fontSize)
  return Number.isFinite(rootSize) && rootSize > 0 ? rootSize : DEFAULT_TRACK_GAP_PX
}

/** 实测文本和可见槽位，侧栏调宽及行尾操作显隐都会重新测量；共享单个 ResizeObserver，卸载时按需释放。 */
export const OverflowLabel = memo(function OverflowLabel({ text }: { text: string }) {
  const viewport = useRef<HTMLSpanElement>(null),
    track = useRef<HTMLSpanElement>(null),
    primary = useRef<HTMLSpanElement>(null),
    duplicate = useRef<HTMLSpanElement>(null)
  const [metrics, setMetrics] = useState({ overflowing: false, distance: 0 })

  const measureRef = useRef<() => void>(() => {})
  measureRef.current = () => {
    const vp = viewport.current
    const copy = primary.current
    if (!vp || !copy) return
    const viewportWidth = vp.clientWidth
    const primaryWidth = copy.scrollWidth
    // 容器处于 display: none 隐藏态时尺寸为 0x0，保留已有溢出状态，避免切页清零回弹风暴。
    if (viewportWidth === 0 && primaryWidth === 0) return
    const overflowing = primaryWidth - viewportWidth > 1
    const distance = overflowing
      ? duplicate.current && duplicate.current.offsetLeft > copy.offsetLeft
        ? duplicate.current.offsetLeft - copy.offsetLeft
        : primaryWidth + readTrackGap(track.current)
      : 0
    setMetrics((before) =>
      before.overflowing === overflowing && Math.abs(before.distance - distance) < 0.5
        ? before
        : { overflowing, distance }
    )
  }

  useLayoutEffect(() => {
    const run = () => measureRef.current()
    const cleanups: (() => void)[] = []
    if (viewport.current) cleanups.push(observeResize(viewport.current, run))
    if (primary.current) cleanups.push(observeResize(primary.current, run))
    return () => {
      for (const cleanup of cleanups) cleanup()
    }
  }, [])

  useLayoutEffect(() => {
    measureRef.current()
  }, [text])

  return (
    <span
      ref={viewport}
      className={`sidebar-overflow-label ${metrics.overflowing ? 'is-overflowing' : ''}`}
      data-overflowing={metrics.overflowing || undefined}
      style={
        {
          '--sidebar-label-scroll-offset': `${-metrics.distance}px`,
          '--sidebar-label-scroll-duration': `${Math.max(3.2, metrics.distance / 44)}s`
        } as CSSProperties
      }
    >
      <span ref={track} className="sidebar-overflow-label-track">
        <span ref={primary} className="sidebar-overflow-label-copy">
          {text}
        </span>
        {metrics.overflowing && (
          <span ref={duplicate} aria-hidden className="sidebar-overflow-label-copy">
            {text}
          </span>
        )}
      </span>
    </span>
  )
})

import { useLayoutEffect, useRef } from 'react'
import { useStore } from 'zustand'
import type { ReactShell } from '@/stores/react/shell'

/** 测量与 DOM 监听归视图，偏好和收放状态归 shell；StrictMode 清理后可重新建立。 */
export function useShellLayout(shell: ReactShell, available: boolean, requiredWidth: number, enabled: boolean) {
  const root = useRef<HTMLDivElement>(null)
  const autoCollapsed = useStore(shell.layout.store, state => state.autoCollapsed && state.available)
  const peeking = useStore(shell.layout.store, state => state.peeking && state.available)
  useLayoutEffect(() => { if (enabled) shell.layout.configure(available, requiredWidth) }, [shell, available, requiredWidth, enabled])
  useLayoutEffect(() => {
    if (!enabled || !root.current) return
    const element = root.current
    let resizeTimer: ReturnType<typeof setTimeout> | undefined, motionTimer: ReturnType<typeof setTimeout> | undefined
    const measure = () => shell.layout.measure(element.getBoundingClientRect().width)
    const observer = new ResizeObserver(measure)
    observer.observe(element); measure()
    const onResize = () => {
      document.body.classList.add('app-window-resizing')
      if (resizeTimer !== undefined) clearTimeout(resizeTimer)
      resizeTimer = setTimeout(() => { resizeTimer = undefined; document.body.classList.remove('app-window-resizing') }, 300)
    }
    const stop = shell.layout.store.subscribe((next, before) => {
      if (next.open === before.open) return
      document.body.classList.add('sidebar-layout-motion')
      if (motionTimer !== undefined) clearTimeout(motionTimer)
      motionTimer = setTimeout(() => { motionTimer = undefined; document.body.classList.remove('sidebar-layout-motion') }, 280)
    })
    const onPointer = (event: PointerEvent) => shell.layout.peek(event.clientX)
    const clearPeek = () => shell.layout.peek(null)
    window.addEventListener('resize', onResize)
    window.addEventListener('pointermove', onPointer, { passive: true })
    window.addEventListener('blur', clearPeek)
    document.documentElement.addEventListener('mouseleave', clearPeek)
    return () => {
      observer.disconnect(); stop()
      window.removeEventListener('resize', onResize); window.removeEventListener('pointermove', onPointer)
      window.removeEventListener('blur', clearPeek); document.documentElement.removeEventListener('mouseleave', clearPeek)
      if (resizeTimer !== undefined) clearTimeout(resizeTimer)
      if (motionTimer !== undefined) clearTimeout(motionTimer)
      document.body.classList.remove('app-window-resizing', 'sidebar-layout-motion', 'sidebar-auto-collapsed', 'sidebar-auto-peek')
      clearPeek()
    }
  }, [shell, enabled])
  useLayoutEffect(() => {
    document.body.classList.toggle('sidebar-auto-collapsed', enabled && autoCollapsed)
    document.body.classList.toggle('sidebar-auto-peek', enabled && peeking)
  }, [enabled, autoCollapsed, peeking])
  return root
}

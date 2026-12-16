import { useLayoutEffect, useRef } from 'react'
import { useStore } from 'zustand'
import type { ReactShell } from '@/stores/react/shell'

// 与 CSS 里侧栏收放（240ms）、窗口缩放过渡的时长对应，类名挂着的时间要略长于动画。
const WINDOW_RESIZING_MS = 300
const SIDEBAR_MOTION_MS = 280

/** 给 body 临时挂一个类，停止触发 `ms` 毫秒后摘掉；返回触发函数与取消函数。 */
function temporaryBodyClass(name: string, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined
  const cancel = () => { if (timer !== undefined) clearTimeout(timer); timer = undefined }
  const trigger = () => {
    document.body.classList.add(name)
    cancel()
    timer = setTimeout(() => { timer = undefined; document.body.classList.remove(name) }, ms)
  }
  return { trigger, cancel }
}

/** 测量与 DOM 监听归视图，偏好和收放状态归 shell；StrictMode 清理后可重新建立。 */
export function useShellLayout(shell: ReactShell, available: boolean, enabled: boolean) {
  const root = useRef<HTMLDivElement>(null)
  const autoCollapsed = useStore(shell.layout.store, state => state.autoCollapsed && state.available)
  const peeking = useStore(shell.layout.store, state => state.peeking && state.available)
  useLayoutEffect(() => { if (enabled) shell.layout.configure(available) }, [shell, available, enabled])
  useLayoutEffect(() => {
    if (!enabled || !root.current) return
    const element = root.current
    const resizing = temporaryBodyClass('app-window-resizing', WINDOW_RESIZING_MS)
    const motion = temporaryBodyClass('sidebar-layout-motion', SIDEBAR_MOTION_MS)
    const measure = () => shell.layout.measure(element.getBoundingClientRect().width)
    const observer = new ResizeObserver(measure)
    observer.observe(element); measure()
    const stop = shell.layout.store.subscribe((next, before) => {
      if (next.open !== before.open) motion.trigger()
    })
    const onPointer = (event: PointerEvent) => shell.layout.peek(event.clientX)
    const clearPeek = () => shell.layout.peek(null)
    window.addEventListener('resize', resizing.trigger)
    window.addEventListener('pointermove', onPointer, { passive: true })
    window.addEventListener('blur', clearPeek)
    document.documentElement.addEventListener('mouseleave', clearPeek)
    return () => {
      observer.disconnect(); stop()
      window.removeEventListener('resize', resizing.trigger); window.removeEventListener('pointermove', onPointer)
      window.removeEventListener('blur', clearPeek); document.documentElement.removeEventListener('mouseleave', clearPeek)
      resizing.cancel(); motion.cancel()
      document.body.classList.remove('app-window-resizing', 'sidebar-layout-motion')
      clearPeek()
    }
  }, [shell, enabled])
  useLayoutEffect(() => {
    document.body.classList.toggle('sidebar-auto-collapsed', enabled && autoCollapsed)
    document.body.classList.toggle('sidebar-auto-peek', enabled && peeking)
    return () => document.body.classList.remove('sidebar-auto-collapsed', 'sidebar-auto-peek')
  }, [enabled, autoCollapsed, peeking])
  return root
}

import { useCallback, useEffect, useRef, useState } from 'react'
import {
  INITIAL_WINGS,
  layoutFlags,
  sameLayoutFlags,
  wingsOnResize,
  wingsOpenComments,
  wingsToggleComments,
  wingsToggleSidebar,
  type LayoutFlags,
  type WingState,
} from './panel-layout.ts'

/**
 * 测量面板根节点宽度并管理两翼开合。拖动面板时只在跨过断点时更新状态，普通像素变化不触发重渲染。
 * `ready` 为根节点挂载的时机（加载与出错时渲染状态页，根节点不在）。
 */
export function useArtifactPanelLayout(ready: boolean) {
  const rootRef = useRef<HTMLDivElement | null>(null)
  const widthRef = useRef(0)
  const [flags, setFlags] = useState<LayoutFlags>(() => layoutFlags(0))
  const [wings, setWings] = useState<WingState>(INITIAL_WINGS)

  useEffect(() => {
    const node = rootRef.current
    if (!node) return
    const handleWidth = (width: number) => {
      if (width <= 0) return
      const prev = widthRef.current
      widthRef.current = width
      const next = layoutFlags(width)
      setFlags((cur) => (sameLayoutFlags(cur, next) ? cur : next))
      setWings((cur) => wingsOnResize(cur, prev, width))
    }
    handleWidth(node.clientWidth)
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver((entries) => {
      handleWidth(Math.round(entries[0]?.contentRect.width ?? node.clientWidth))
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [ready])

  const currentWidth = () => rootRef.current?.clientWidth || widthRef.current

  return {
    rootRef,
    compact: flags.compact,
    sidebarOverlay: flags.sidebarOverlay,
    sidebarOpen: wings.sidebarOpen,
    commentsOpen: wings.commentsOpen,
    toggleSidebar: useCallback(() => setWings((s) => wingsToggleSidebar(s, currentWidth())), []),
    closeSidebar: useCallback(() => setWings((s) => (s.sidebarOpen ? { ...s, sidebarOpen: false } : s)), []),
    openComments: useCallback(() => setWings((s) => wingsOpenComments(s, currentWidth())), []),
    closeComments: useCallback(() => setWings((s) => (s.commentsOpen ? { ...s, commentsOpen: false } : s)), []),
    toggleComments: useCallback(() => setWings((s) => wingsToggleComments(s, currentWidth())), []),
  }
}

export type ArtifactPanelLayout = ReturnType<typeof useArtifactPanelLayout>

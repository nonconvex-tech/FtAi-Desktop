import { useLayoutEffect, useRef } from 'react'
import { useStore } from 'zustand'
import { buildMcpAppHostContext } from '@/lib/mcp-app-host'
import {
  findMcpAppScrollHost,
  isMcpAppHostHidden,
  isMcpAppHostInView,
  moveMcpAppNode,
} from '@/lib/mcp-app-geometry'
import type { McpAppEntry, ReactMcpApps } from '@/stores/react/mcp-apps'

export interface McpAppSurfaceSize {
  width: number
  height: number
}

export const DEFAULT_MCP_APP_SURFACE_SIZE: McpAppSurfaceSize = { width: 640, height: 240 }

/** 将表面壳节点移入离屏保活仓并冻结尺寸，避免隐藏期间归零触发 iframe 内部重排。 */
export function parkMcpAppSurface(stash: HTMLElement, shell: HTMLElement, size: McpAppSurfaceSize): void {
  shell.dataset.mcpAppParked = 'true'
  shell.style.width = `${size.width}px`
  shell.style.height = `${size.height}px`
  shell.inert = true
  shell.setAttribute('aria-hidden', 'true')
  moveMcpAppNode(stash, shell)
}

/** 将表面壳节点原子接入目标锚点/面板，交给浏览器原生布局与滚动合成。 */
function attachMcpAppSurface(target: HTMLElement, shell: HTMLElement): void {
  delete shell.dataset.mcpAppParked
  shell.style.width = ''
  shell.style.height = ''
  shell.inert = false
  shell.setAttribute('aria-hidden', 'false')
  moveMcpAppNode(target, shell)
}

/**
 * 原生流布局绑定：inline 时直接经 `moveBefore` 把 iframe 壳迁入锚点随聊天原生滚动，
 * fullscreen 时原子迁入右侧面板宿主，不可见、折叠或切会话时迁回离屏保活仓。
 * 全程零 `scroll` 事件监听与坐标追踪，仅用目标 `ResizeObserver` 与 `IntersectionObserver` 维护尺寸和 LRU 可见态。
 */
export function useMcpAppPlacement(
  apps: ReactMcpApps,
  entry: McpAppEntry,
  shell: HTMLElement,
  stash: HTMLElement,
  visible: boolean,
  onSizeChange?: (node: HTMLElement, size: McpAppSurfaceSize) => void,
) {
  const borderInset = entry.prefersBorder ? 2 : 0
  const shellInlineHeight = (entry.height || DEFAULT_MCP_APP_SURFACE_SIZE.height) + borderInset
  const lastSize = useRef<McpAppSurfaceSize>({
    width: DEFAULT_MCP_APP_SURFACE_SIZE.width,
    height: shellInlineHeight,
  })
  const inlineHeight = useRef(shellInlineHeight)
  inlineHeight.current = shellInlineHeight
  const hosts = useStore(apps.store, state => state.hosts.get(entry.key))

  // 内联高度随流式内容增长时只更新保活尺寸快照，不重建观察器也不搬动节点。
  useLayoutEffect(() => {
    if (entry.mode === 'inline' && entry.height > 0) {
      const nextHeight = entry.height + borderInset
      lastSize.current = { width: lastSize.current.width, height: nextHeight }
      onSizeChange?.(shell, lastSize.current)
      if (shell.dataset.mcpAppParked === 'true') {
        shell.style.height = `${nextHeight}px`
      }
    }
  }, [borderInset, entry.mode, entry.height, onSizeChange, shell])

  useLayoutEffect(() => {
    const rawHost = hosts?.[entry.mode]?.element
    const target = visible && !(entry.mode === 'inline' && entry.collapsed) && !isMcpAppHostHidden(rawHost)
      ? rawHost
      : undefined

    function pushContext(width: number, height: number, inView: boolean) {
      if (width > 0 && height > 0) {
        lastSize.current = { width, height }
        onSizeChange?.(shell, lastSize.current)
      }
      const size = lastSize.current
      const viewportWidth = Math.max(1, size.width - borderInset)
      const viewportHeight = Math.max(1, size.height - borderInset)
      apps.setContext(entry.key, buildMcpAppHostContext({
        toolCallId: entry.item.id,
        toolName: entry.item.tool,
        theme: document.documentElement.classList.contains('dark') ? 'dark' : 'light',
        locale: document.documentElement.lang || 'zh-CN',
        displayMode: entry.mode,
        width: viewportWidth,
        height: entry.mode === 'fullscreen' ? viewportHeight : undefined,
      }), inView)
    }

    if (!target) {
      parkMcpAppSurface(stash, shell, lastSize.current)
      pushContext(lastSize.current.width, lastSize.current.height, false)
      return
    }

    attachMcpAppSurface(target, shell)
    const scrollHost = entry.mode === 'inline' ? findMcpAppScrollHost(target) : null
    let inView = entry.mode === 'fullscreen' ? true : isMcpAppHostInView(target, scrollHost)

    function syncDimensions() {
      if (!target || isMcpAppHostHidden(target)) return
      const rect = target.getBoundingClientRect()
      const width = rect.width > 0 ? rect.width : lastSize.current.width
      const height = entry.mode === 'inline'
        ? inlineHeight.current
        : (rect.height > 0 ? rect.height : lastSize.current.height)
      pushContext(width, height, inView)
    }

    syncDimensions()

    const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(syncDimensions) : null
    resize?.observe(target)

    const theme = typeof MutationObserver === 'function' ? new MutationObserver(syncDimensions) : null
    theme?.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'lang'] })

    // 仅在 inline 态用 IntersectionObserver 维护视口可见性供 LRU 休眠判定，滚动过程不触发布局读取。
    const intersection = entry.mode === 'inline' && typeof IntersectionObserver === 'function'
      ? new IntersectionObserver(
          records => {
            const latest = records[records.length - 1]
            if (!latest) return
            const next = latest.isIntersecting
            if (next !== inView) {
              inView = next
              apps.setVisible(entry.key, inView)
            }
          },
          { root: scrollHost, threshold: 0 },
        )
      : null
    intersection?.observe(target)

    return () => {
      resize?.disconnect()
      theme?.disconnect()
      intersection?.disconnect()
    }
  }, [apps, borderInset, entry.key, entry.phase, entry.mode, entry.collapsed, entry.item.id, entry.item.tool, hosts, onSizeChange, shell, stash, visible])
}

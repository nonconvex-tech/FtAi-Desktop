import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useStore } from 'zustand'
import { IconMaximize, IconMinimize, IconX } from '@tabler/icons-react'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useOptionalShell } from '@/composables/react/useShell'
import { useMainSessionId } from '@/composables/react/useMainSessionId'
import {
  DEFAULT_MCP_APP_SURFACE_SIZE,
  parkMcpAppSurface,
  useMcpAppPlacement,
  type McpAppSurfaceSize,
} from '@/composables/react/useMcpAppPlacement'
import { isVisualizeMcpTool } from '@/lib/mcp-app-host'
import { findMcpAppScrollHost, isMcpAppHostInView } from '@/lib/mcp-app-geometry'
import { mcpAppKey, type McpAppEntry } from '@/stores/react/mcp-apps'
import type { ChatItem } from '@/types'
import { Button, IconButton } from '@ftai/design-system'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'

const NO_SUBSCRIBE = () => () => {}

function mcpAppTitle(item: Extract<ChatItem, { type: 'mcpToolCall' }>): string {
  if (
    isVisualizeMcpTool(item.server, item.tool) &&
    item.arguments &&
    typeof item.arguments === 'object' &&
    !Array.isArray(item.arguments) &&
    typeof item.arguments.title === 'string' &&
    item.arguments.title.trim() !== ''
  ) {
    return item.arguments.title.trim()
  }
  return item.tool
}

export function McpAppAnchor({
  sessionId,
  item,
  active = true,
  className = 'mt-2',
}: {
  sessionId: string
  active?: boolean
  className?: string
  item: Extract<ChatItem, { type: 'mcpToolCall' }>
}) {
  const { mcpApps } = useApplication(), { t } = useCoreMessages()
  const outer = useRef<HTMLDivElement>(null), host = useRef<HTMLDivElement>(null)
  const key = mcpAppKey(sessionId, item.id), entry = useStore(mcpApps.store, state => state.entries.get(key))
  useLayoutEffect(() => { if (active) mcpApps.ensure(sessionId, item) }, [mcpApps, sessionId, item, active])
  useLayoutEffect(() => {
    if (active && host.current) return mcpApps.registerHost(key, 'inline', host.current)
  }, [mcpApps, key, entry?.instanceId, active])
  // 离屏休眠的内联实例保持占位高度不变；滚回视口附近时自动唤醒重建 iframe。
  useEffect(() => {
    const node = outer.current
    if (!active || !node || entry?.phase !== 'hibernated' || entry.mode !== 'inline' || entry.collapsed) return
    const scrollHost = findMcpAppScrollHost(node)
    if (typeof IntersectionObserver === 'function') {
      const observer = new IntersectionObserver(
        records => {
          if (records.some(record => record.isIntersecting)) mcpApps.wake(key)
        },
        { root: scrollHost, rootMargin: '240px 0px' },
      )
      observer.observe(node)
      return () => observer.disconnect()
    }
    const check = () => { if (isMcpAppHostInView(node, scrollHost)) mcpApps.wake(key) }
    window.addEventListener('scroll', check, true)
    check()
    return () => window.removeEventListener('scroll', check, true)
  }, [active, entry?.collapsed, entry?.mode, entry?.phase, key, mcpApps])

  // 内置可视化处于右栏全屏且内联高度归零时，隐藏空锚点的额外纵向间距。
  // 带描边（prefersBorder）的表面上下各占 1px 边框，锚点外框补足 2px，确保内层 iframe 获得 App 请求的完整视口高度而不触发 2px 误滚。
  const zeroInline = !active || entry?.mode === 'fullscreen' || entry?.collapsed
  const borderInset = entry?.prefersBorder ? 2 : 0
  return <div ref={outer} className={'react-chat-mcp-anchor relative min-w-0'+(zeroInline ? '' : className ? ` ${className}` : '')} data-mcp-app-inline-host={item.id} data-mcp-app-session={sessionId}
    style={{ height: zeroInline ? 0 : entry?.phase === 'failed' ? 'auto' : (entry?.height ?? 240) + borderInset }}>
    {/* 独立的无子元素承载槽，专供 moveBefore 原子迁入/迁出 iframe 壳节点，不与失败提示等 React 子节点混排。 */}
    <div ref={host} className="pointer-events-none absolute inset-0" />
    {entry?.phase === 'failed' && <div role="status" className="relative flex items-center gap-2 rounded-surface border border-border/70 bg-muted/20 px-4 py-3 text-xs text-muted-foreground"><span className="min-w-0 flex-1">{t(entry.errorKey ?? 'chat.mcpApp.loadFailed')}</span><Button size="md" variant="ghost" onClick={() => mcpApps.reopen(key)}>{t('chat.mcpApp.reopen')}</Button></div>}
  </div>
}

/**
 * 离屏保活仓与原生 DOM 壳管理器：每个活跃 instanceId 持有唯一一个命令式 `<section>`，
 * 通过 React Portal 渲染 iframe 与工具按钮，并经 `moveBefore` 在锚点、侧栏与保活仓之间原子搬迁。
 * 这样内联态直接留在聊天原生滚动流内，同时切会话、开设置与进出侧栏均不重载 iframe。
 */
export const McpAppLayer = memo(function McpAppLayer({ visible }: { visible: boolean }) {
  const application = useApplication(), shell = useOptionalShell(), { mcpApps } = application
  // 侧栏表面跟随主列会话及其侧聊；已安排页选中的会话不等于首页当前会话。
  const entries = useStore(mcpApps.store, state => state.entries), sessionId = useMainSessionId()
  useStore(application.sideChats.store, state => (entries.size === 0 ? null : state.scopes))
  // 只订阅与 iframe 显隐相关的分栏结构字段，无 MCP App 或仅面板改宽（panels.setSize）时不触发重渲染。
  useSyncExternalStore(
    shell ? shell.panels.store.subscribe : NO_SUBSCRIBE,
    () => {
      if (!shell || mcpApps.store.getState().entries.size === 0) return ''
      const s = shell.panels.store.getState()
      const scope = s.scopeKey ? s.scopes.get(s.scopeKey) : undefined
      return `${s.scopeKey ?? ''}|${s.available ? 1 : 0}|${s.fullView ? 1 : 0}|${s.mainViewActive ? 1 : 0}|${scope?.open ? 1 : 0}|${scope?.sideActive ?? ''}|${scope?.bottomOpen ? 1 : 0}|${scope?.bottomActive ?? ''}`
    },
  )
  const [stash, setStash] = useState<HTMLDivElement | null>(null)
  const shells = useRef(new Map<string, HTMLElement>())
  const sizes = useRef(new WeakMap<HTMLElement, McpAppSurfaceSize>())

  const bindStash = useCallback((node: HTMLDivElement | null) => {
    if (node) node.inert = true
    setStash(node)
  }, [])
  const recordSize = useCallback((node: HTMLElement, size: McpAppSurfaceSize) => {
    sizes.current.set(node, size)
  }, [])

  // 宿主卸载前由 registerHost 清理回调同步触发，将其中承载的壳节点原子撤回保活仓，防止随锚点被移除导致 iframe 重载。
  useLayoutEffect(() => {
    if (!stash) return
    return mcpApps.setHostEvacuator(element => {
      for (const node of shells.current.values()) {
        if (node.parentNode === element) {
          parkMcpAppSurface(stash, node, sizes.current.get(node) ?? DEFAULT_MCP_APP_SURFACE_SIZE)
        }
      }
    })
  }, [mcpApps, stash])

  const activeEntries = [...entries.values()].filter(entry => entry.phase !== 'failed' && entry.phase !== 'hibernated')

  useLayoutEffect(() => {
    const activeIds = new Set(activeEntries.map(entry => entry.instanceId))
    for (const [instanceId, node] of shells.current) {
      if (!activeIds.has(instanceId)) {
        node.remove()
        shells.current.delete(instanceId)
      }
    }
  })

  useLayoutEffect(() => () => {
    // React 18 布局清理早于 removeChild 执行；延迟到微任务核对 stash 真正断连后才销毁残留壳节点，兼容 StrictMode 重放。
    if (!stash) return
    queueMicrotask(() => {
      if (stash.isConnected) return
      for (const node of shells.current.values()) node.remove()
      shells.current.clear()
    })
  }, [stash])

  function acquireShell(instanceId: string): HTMLElement {
    let node = shells.current.get(instanceId)
    if (!node) {
      node = document.createElement('section')
      node.className = 'react-mcp-surface flex min-h-0 flex-col overflow-hidden'
      node.dataset.mcpAppInstance = instanceId
      parkMcpAppSurface(stash!, node, DEFAULT_MCP_APP_SURFACE_SIZE)
      shells.current.set(instanceId, node)
    } else if (!node.isConnected && stash?.isConnected) {
      parkMcpAppSurface(stash, node, sizes.current.get(node) ?? DEFAULT_MCP_APP_SURFACE_SIZE)
    }
    return node
  }

  const related = application.relatedSessionIds(sessionId)
  return <>
    <div ref={bindStash} className="react-mcp-stash" data-mcp-app-stash="true" aria-hidden="true" />
    {stash && activeEntries.map(entry => {
      const surfaceVisible = visible && (
        entry.mode === 'inline'
          ? application.isSessionVisible(entry.sessionId)
          : related.includes(entry.sessionId)
      )
      return <Surface
        key={entry.instanceId}
        entry={entry}
        shell={acquireShell(entry.instanceId)}
        stash={stash}
        visible={surfaceVisible}
        onSizeChange={recordSize}
      />
    })}
  </>
})

function Surface({
  entry,
  shell,
  stash,
  visible,
  onSizeChange,
}: {
  entry: McpAppEntry
  shell: HTMLElement
  stash: HTMLElement
  visible: boolean
  onSizeChange(node: HTMLElement, size: McpAppSurfaceSize): void
}) {
  const { mcpApps } = useApplication(), { t } = useCoreMessages()
  const isVisualize = isVisualizeMcpTool(entry.item.server, entry.item.tool)
  const title = mcpAppTitle(entry.item)
  const label = t('chat.mcpApp.surfaceLabel', { tool: title })

  useLayoutEffect(() => {
    shell.className = 'react-mcp-surface flex min-h-0 flex-col overflow-hidden' + (entry.prefersBorder ? ' rounded-surface border border-border/70 bg-background' : '')
    shell.dataset.mcpAppInstance = entry.instanceId
    shell.dataset.mcpAppKey = entry.key
    shell.setAttribute('aria-label', label)
  }, [entry.instanceId, entry.key, entry.prefersBorder, label, shell])

  useMcpAppPlacement(mcpApps, entry, shell, stash, visible, onSizeChange)
  const bind = useCallback((node: HTMLIFrameElement | null) => { if (node) mcpApps.bindFrame(entry.key, node) }, [mcpApps, entry.key, entry.instanceId])
  const allowAttr = isVisualize
    ? "camera 'none'; microphone 'none'; geolocation 'none'; clipboard-write"
    : "camera 'none'; microphone 'none'; geolocation 'none'; clipboard-write 'none'"

  return createPortal(<>
    <iframe ref={bind} title={label} className="block h-full min-h-0 w-full flex-1 bg-transparent" sandbox="allow-scripts allow-same-origin" referrerPolicy="no-referrer" allow={allowAttr} />
    {entry.phase === 'loading' && <div role="status" className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-surface border border-border/60 bg-muted/20 px-4 text-xs text-muted-foreground">{t(isVisualize ? 'chat.mcpApp.visualizeLoading' : 'chat.mcpApp.loading')}</div>}
    {/* 内置可视化自带悬停工具栏与离屏自动休眠，不叠加宿主常驻关闭钮以免遮挡画布右上角工具栏；第三方 MCP App 保留原入口。 */}
    {!isVisualize && <div className="absolute right-2 top-2 z-20 flex gap-1">
      {entry.hostToggle && <SurfaceButton label={t(entry.mode === 'inline' ? 'chat.mcpApp.openInSidePanel' : 'chat.mcpApp.exitSidePanel')} onClick={() => mcpApps.setMode(entry.key, entry.mode === 'inline' ? 'fullscreen' : 'inline')}>{entry.mode === 'inline' ? <IconMaximize className="size-3.5" aria-hidden="true" /> : <IconMinimize className="size-3.5" aria-hidden="true" />}</SurfaceButton>}
      <SurfaceButton label={t('chat.mcpApp.close', { tool: entry.item.tool })} onClick={() => mcpApps.close(entry.key)}><IconX className="size-3.5" aria-hidden="true" /></SurfaceButton>
    </div>}
  </>, shell)
}

function SurfaceButton({ label, onClick, children }: { label: string; onClick(): void; children: ReactNode }) {
  return <Tooltip><TooltipTrigger asChild><IconButton variant="ghost" size="sm" className="border border-border/60 bg-background/80 text-muted-foreground backdrop-blur-sm hover:bg-background hover:text-foreground" label={label} onClick={onClick} icon={children} /></TooltipTrigger><TooltipContent side="left">{label}</TooltipContent></Tooltip>
}

/** 最小 MCP 标签面板只登记挂载点，返回聊天和切标签都经 moveBefore 复用原 iframe。 */
export function McpAppPanel({ hidden = false }: { hidden?: boolean }) {
  const application = useApplication(), { mcpApps, workspace } = application, { t } = useCoreMessages(), host = useRef<HTMLDivElement>(null)
  useStore(workspace.store, state => state.currentSessionId)
  useStore(application.sideChats.store)
  const entries = useStore(mcpApps.store, state => state.entries), panels = useStore(mcpApps.store, state => state.panels)
  const sessionId = application.mcpPanelSession()
  const tabs = [...entries.values()].filter(entry => entry.sessionId === sessionId && entry.mode === 'fullscreen' && entry.phase !== 'failed' && entry.phase !== 'hibernated')
  const active = hidden ? undefined : tabs.find(entry => entry.key === panels.get(sessionId ?? '')) ?? tabs[0]
  useLayoutEffect(() => {
    if (active && host.current) return mcpApps.registerHost(active.key, 'fullscreen', host.current)
  }, [mcpApps, active?.key, active?.instanceId])
  if (!active) return null
  return <aside className="react-mcp-panel flex min-h-0 min-w-0 flex-col" aria-label={t('sidePanel.tabs.mcpApp')}>
    <div className="page-toolbar page-toolbar-panel shrink-0"><div className="flex min-w-0 flex-1 overflow-x-auto" role="tablist" aria-label={t('sidePanel.tabs.mcpApp')}>
      {tabs.map(tab => <Button key={tab.key} id={"mcp-tab-"+tab.instanceId} role="tab" aria-selected={tab.key === active.key} aria-controls={"mcp-panel-"+tab.instanceId} tabIndex={tab.key === active.key ? 0 : -1} variant="ghost" size="md" className="tab-strip-tab shrink-0" onClick={() => mcpApps.setMode(tab.key, 'fullscreen')} onKeyDown={event => {
        const index = tabs.indexOf(tab), next = event.key === 'ArrowRight' ? (index + 1) % tabs.length : event.key === 'ArrowLeft' ? (index + tabs.length - 1) % tabs.length : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : -1
        if (next < 0) return
        event.preventDefault(); mcpApps.setMode(tabs[next].key, 'fullscreen'); document.getElementById('mcp-tab-'+tabs[next].instanceId)?.focus()
      }}>{mcpAppTitle(tab.item)}</Button>)}
    </div><IconButton variant="ghost" size="sm" label={t('chat.mcpApp.exitSidePanel')} title={t('chat.mcpApp.exitSidePanel')} onClick={() => mcpApps.setMode(active.key, 'inline')} icon={<IconMinimize className="size-3.5" aria-hidden="true" />} /></div>
    <div ref={host} id={"mcp-panel-"+active.instanceId} role="tabpanel" aria-labelledby={"mcp-tab-"+active.instanceId} className="relative min-h-0 flex-1" data-mcp-app-panel-host={active.item.id} />
  </aside>
}

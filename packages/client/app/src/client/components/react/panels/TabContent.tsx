import { createElement, memo, useLayoutEffect, useRef } from 'react'
import { useStore } from 'zustand'
import { useApplication } from '@/composables/react/useApplication'
import { useShell } from '@/composables/react/useShell'
import { logger } from '@/lib/logger'
import { featureTabValue, type PanelTab } from '@/stores/react/panel-state'
import { BrowserContent } from './BrowserContent'
import { FilePanel } from './FilePanel'
import { ReviewPanel } from './ReviewPanel'
import { SideChatPanel } from './SideChatPanel'
import { SubAgentPanel } from './SubAgentPanel'
import { mayTakeFocus } from './tab-focus'
import { SlotErrorBoundary } from '../SlotErrorBoundary'

/** 固定树位置的内容宿主：面板开合与切换完整视图只改外壳几何，不换 portal 容器或 key；memo 隔离避免外壳尺寸变动重渲染内部重内容。 */
export const TabContent = memo(function TabContent({ tab, visible }: { tab: PanelTab; visible: boolean }) {
  if ('registration' in tab) return <FeatureContent tab={tab} visible={visible} />
  switch (tab.kind) {
    case 'file':
      return <FilePanel tab={tab} visible={visible} />
    case 'review':
      return <ReviewPanel tab={tab} visible={visible} />
    case 'browser':
      return <BrowserContent id={tab.id} visible={visible} />
    case 'mcpApp':
      return <McpContent appKey={tab.key} visible={visible} />
    case 'sideChat':
      return <SideChatPanel id={tab.id} visible={visible} />
    case 'subAgent':
      return <SubAgentPanel tab={tab} visible={visible} />
  }
})
function FeatureContent({ tab, visible }: { tab: Extract<PanelTab, { registration: unknown }>; visible: boolean }) {
  const { panels } = useShell(),
    spec = tab.registration.feature.sidePanelTab!,
    // 只有看得见的才响应聚焦请求，避免隐藏标签被无关的聚焦唤醒。
    focusRevision = useStore(panels.store, (state) => (visible ? state.focusRevision : 0))
  useLayoutEffect(() => {
    if (!visible || !mayTakeFocus(panels, tab.id)) return
    try {
      spec.focus?.(featureTabValue(tab))
    } catch (error) {
      logger.warn('[react:panels] feature focus failed', { kind: tab.kind, error })
    }
  }, [tab.id, visible, focusRevision])
  return <SlotErrorBoundary feature={tab.registration.feature} slot="sidePanelTab" page>{createElement(spec.component, { tab: featureTabValue(tab) })}</SlotErrorBoundary>
}
function McpContent({ appKey, visible }: { appKey: string; visible: boolean }) {
  const { mcpApps } = useApplication(),
    host = useRef<HTMLDivElement>(null)
  const entry = useStore(mcpApps.store, (state) => state.entries.get(appKey))
  useLayoutEffect(() => {
    if (visible && host.current && entry) return mcpApps.registerHost(appKey, 'fullscreen', host.current)
  }, [mcpApps, appKey, entry?.instanceId, visible])
  return <div ref={host} data-mcp-app-panel-host={entry?.item.id} className="relative min-h-0 flex-1" />
}

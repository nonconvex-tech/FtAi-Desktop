import { createElement, type ReactNode } from 'react'
import { useStore } from 'zustand'
import type { FeatureHost } from '@/stores/react/feature-host'
import { logger } from '@/lib/logger'
import { SlotErrorBoundary } from './SlotErrorBoundary'

export type FeatureSlotKind = 'view' | 'settings' | 'overlay' | 'banner' | 'sidebarNotice' | 'railFooter' | 'chatHeader'

/** 通用插槽只读注册表，不认识任何插件；serial 让同 id 的新一代定义必定重新挂载。 */
export function FeatureSlot({ host, kind, featureId }: { host: FeatureHost; kind: FeatureSlotKind; featureId?: string }) {
  const registrations = useStore(host.registry.store, state => state.registrations)
  // canOpen / canOpenSettings 依赖宿主外部的身份与开关状态；这些变化只体现为 revision 递增，订阅它以重新判定可见性。
  useStore(host.store, state => state.revision)
  return <>{registrations.flatMap(registration => {
    const feature = registration.feature
    if (featureId !== undefined && feature.id !== featureId) return []
    if (kind === 'view' && !host.canOpen(registration)) return []
    if (kind === 'settings' && !host.canOpenSettings(registration)) return []
    const component = kind === 'view' ? feature.view?.component : kind === 'settings' ? feature.settings?.component : feature[kind]
    return component ? [<SlotErrorBoundary key={registration.serial} feature={feature} slot={kind} page={kind === 'view' || kind === 'settings'}>{createElement(component)}</SlotErrorBoundary>] : []
  })}</>
}

/** 解析失败/被撤销后保留原文；载荷只在 parse 和本块组件之间传递，不进入应用领域模型。 */
export function FeatureMarkdown({ host, lang, content, fallback }: { host: FeatureHost; lang: string; content: string; fallback?: ReactNode }) {
  const snapshot = useStore(host.registry.store)
  const block = snapshot.markdown.get(lang)
  let data: unknown = null
  try { data = block?.parse(content) ?? null } catch (error) { logger.error('[react:features] markdown parse failed', { lang, error }) }
  const registration = snapshot.registrations.find(({ feature }) => feature.markdownBlocks?.includes(block!))
  const source = fallback ?? <pre className="text-chat-code"><code>{content}</code></pre>
  if (!block || data === null || !registration) return <>{source}</>
  return <SlotErrorBoundary key={registration.serial} feature={registration.feature} slot="markdown" fallback={source}>{createElement(block.component, { data })}</SlotErrorBoundary>
}

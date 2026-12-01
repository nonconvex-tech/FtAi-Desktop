/** 文档产物框架界面一半：注册 Slides / Document 右栏面板、对话摘要区块、消息卡片与自动打开监听。 */
import { createElement } from 'react'
import type { Context } from 'cordis'
import type { FeatureTab } from '@ftai/plugin-sdk/features'
import type {} from '@ftai/plugin-sdk/features'
import type {} from '@ftai/plugin-sdk/remote'
import type {} from '@ftai/plugin-artifacts/remote'
import { createLogger } from '@ftai/plugin-sdk/app'
import { registerChatTurnCardProvider } from '@ftai/plugin-sdk-internal/app'
import { IconFileSpark } from '@tabler/icons-react'
import enMeta from '../../locale/en.json'
import zhMeta from '../../locale/zh-CN.json'
import { createDocumentTabComponent } from './DocumentTab.tsx'
import enUS from './i18n/en-US.ts'
import zhCN from './i18n/zh-CN.ts'
import { createArtifactsBridge } from './remote-store.ts'
import { createSlidesCards, type SlidesCardData } from './SlidesCard.tsx'
import { createSlidesTabComponent } from './SlidesTab.tsx'
import type { ArtifactTabData } from './workspace/tab-data.ts'

export const name = '@ftai/plugin-artifacts'
export const inject = ['ftaiFeatures', 'remote']

function parseSlidesCardBlock(content: string): SlidesCardData | null {
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>
    if (!parsed || typeof parsed.id !== 'string' || !parsed.id.trim()) return null
    const title = typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title.trim() : 'Slides'
    const type = typeof parsed.type === 'string' && parsed.type.trim() ? parsed.type.trim() : 'slides'
    const slideCount = typeof parsed.slideCount === 'number' ? parsed.slideCount : undefined
    return {
      id: parsed.id.trim(),
      title,
      type,
      ...(slideCount !== undefined ? { slideCount } : {}),
    }
  } catch {
    return null
  }
}

export function apply(ctx: Context) {
  const logger = createLogger('artifacts')
  const messages = ctx.ftaiFeatures.createMessageScope({
    'zh-CN': { ...zhCN, feature: zhMeta.meta },
    'en-US': { ...enUS, feature: enMeta.meta },
  })
  const bridge = createArtifactsBridge(ctx, logger)
  ctx.effect(() => () => bridge.dispose(), 'artifacts: client-bridge')

  const SlidesTab = createSlidesTabComponent({
    bridge,
    messages,
    logger,
    invalidate: () => ctx.ftaiFeatures.invalidate(),
  })
  const DocumentTab = createDocumentTabComponent({
    bridge,
    messages,
    logger,
    invalidate: () => ctx.ftaiFeatures.invalidate(),
  })

  /** 统一产物路由壳：按 `tab.data.type` 分发到 Document 或 Slides 右栏面板。 */
  function ArtifactTab(props: { tab: FeatureTab<ArtifactTabData> }) {
    return props.tab.data.type === 'document'
      ? createElement(DocumentTab, props)
      : createElement(SlidesTab, props)
  }
  const { ChatSummary, SlidesCard, TurnSlidesCards, AutoOpenListener } = createSlidesCards({
    bridge,
    messages,
  })
  ctx.effect(
    () => registerChatTurnCardProvider({ id: 'artifacts', component: TurnSlidesCards }),
    'artifacts: turn-cards',
  )

  ctx.ftaiFeatures.register({
    id: 'artifacts',
    name: () => messages.t('feature.title'),
    description: () => messages.t('feature.description'),
    alwaysOn: true,
    chatSummary: ChatSummary,
    overlay: AutoOpenListener,
    markdownBlocks: [
      {
        lang: 'ftai-artifact',
        parse: parseSlidesCardBlock,
        component: SlidesCard,
        plainText: (data: SlidesCardData) => data.title,
      },
    ],
    sidePanelTab: {
      component: ArtifactTab,
      // 标签图标按功能注册、不能按标签区分：用两种产物通用的图标，不让文档也显示成幻灯片
      icon: IconFileSpark,
      title: (tab) => {
        const data = tab.data as ArtifactTabData | undefined
        const fallback = data?.type === 'document' ? messages.t('doc.tabTitle') : messages.t('tabTitle')
        if (!data?.artifactId) return fallback
        return bridge.cachedTitle(data.artifactId) ?? data.title ?? fallback
      },
      tooltip: (tab) => {
        const data = tab.data as ArtifactTabData | undefined
        const fallback = data?.type === 'document' ? messages.t('doc.tabTitle') : messages.t('tabTitle')
        if (!data?.artifactId) return fallback
        return bridge.cachedTitle(data.artifactId) ?? data.title ?? fallback
      },
      surfaces: ['side'],
      minWidth: 520,
      create: {
        label: () => messages.t('tabTitle'),
        available: () => false,
        data: (): ArtifactTabData => ({ artifactId: '', type: 'slides' }),
      },
      persist: {
        save: (data: ArtifactTabData) => ({
          artifactId: data.artifactId,
          type: data.type,
          ...(data.title ? { title: data.title } : {}),
        }),
        restore: (saved: Record<string, unknown>): ArtifactTabData | null => {
          const artifactId = typeof saved.artifactId === 'string' ? saved.artifactId.trim() : ''
          if (!artifactId) return null
          const type = typeof saved.type === 'string' && saved.type.trim() ? saved.type.trim() : 'slides'
          const title = typeof saved.title === 'string' && saved.title.trim() ? saved.title.trim() : undefined
          return { artifactId, type, ...(title ? { title } : {}) }
        },
      },
    },
  })
}

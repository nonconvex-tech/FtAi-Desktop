/** 系统更新送达通道；React 界面经主进程窄接口调用，状态仅属于本次激活。 */
import type { Context } from 'cordis'
import type {} from '@ftai/plugin-sdk/features'
import { preferences, appInfo, createLogger } from '@ftai/plugin-sdk/app'
import { appReleaseNotes, appUpdater, track } from '@ftai/plugin-sdk-internal/app'
import { IconRefreshDot } from '@tabler/icons-react'
import { createUpdater, resolveCollapsedSidebarAttention } from './react/runtime.ts'
import { createViews } from './react/Views.tsx'
import zhCN from './i18n/zh-CN.ts'
import enUS from './i18n/en-US.ts'
import zhMeta from '../../locale/zh-CN.json'
import enMeta from '../../locale/en.json'

export const name = '@ftai/plugin-update'
export const inject = ['ftaiFeatures']
export function apply(ctx: Context) {
  const messages = ctx.ftaiFeatures.createMessageScope({ 'zh-CN': { ...zhCN, feature: zhMeta.meta }, 'en-US': { ...enUS, feature: enMeta.meta } })
  const runtime = createUpdater(
    appUpdater,
    preferences('update'),
    appInfo.version,
    createLogger('update'),
    (event, properties) => track('update', event, properties),
    { uiStorage: preferences('update-ui'), bundledReleaseNotes: appReleaseNotes },
  )
  const { Settings, SidebarNotice, Overlay } = createViews(runtime, messages)
  let lastAttentionKey = ''
  const unwatchAttention = runtime.subscribe(() => {
    const attention = resolveCollapsedSidebarAttention(runtime.getSnapshot())
    const nextKey = attention ? `${attention.kind}:${attention.tone}` : ''
    if (nextKey !== lastAttentionKey) {
      lastAttentionKey = nextKey
      ctx.ftaiFeatures.invalidate()
    }
  })
  ctx.ftaiFeatures.register({
    id: 'update', name: () => messages.t('feature.title'), description: () => messages.t('feature.description'), alwaysOn: true,
    overlay: Overlay,
    sidebarNotice: SidebarNotice,
    sidebarAttention: () => {
      const attention = resolveCollapsedSidebarAttention(runtime.getSnapshot())
      if (!attention) return null
      const key = attention.kind === 'failed'
        ? 'sidebar.collapsedFailed'
        : attention.kind === 'waiting-idle'
          ? 'sidebar.collapsedWaiting'
          : 'sidebar.collapsedReady'
      return { label: messages.t(key), tone: attention.tone }
    },
    setup: runtime.start,
    commands: [{ id: 'check', label: () => messages.t('checkForUpdates'), run: () => { void runtime.checkForUpdates(true) } }],
    settings: { label: () => messages.t('settings.navLabel'), icon: IconRefreshDot, group: 'personal', order: 50, component: Settings },
  })
  ctx.effect(() => appUpdater?.onMenuCheck?.(() => { void runtime.checkForUpdates(true) }) ?? (() => {}), 'update: app menu')
  ctx.effect(() => () => { unwatchAttention(); runtime.dispose() }, 'update: React state')
}

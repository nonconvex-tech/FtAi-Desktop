/** 只有界面一半：来源从应用已有的会话消息算出，不写会话、不发请求。见 docs/features/chat-sources.md。 */
import type { Context } from 'cordis'
import type {} from '@ftai/plugin-sdk/features'
import { IconBooks } from '@tabler/icons-react'
import zhCN from './i18n/zh-CN.ts'
import enUS from './i18n/en-US.ts'
import zhMeta from '../../locale/zh-CN.json'
import enMeta from '../../locale/en.json'
import { createViews } from './react/Views.tsx'

export const name = '@ftai/plugin-sources'
export const inject = ['ftaiFeatures']
export function apply(ctx: Context) {
  const messages = ctx.ftaiFeatures.createMessageScope({
    'zh-CN': { ...zhCN, feature: zhMeta.meta },
    'en-US': { ...enUS, feature: enMeta.meta },
  })
  const { Section, Panel } = createViews(messages)
  ctx.ftaiFeatures.register({
    id: 'sources',
    name: () => messages.t('feature.title'),
    description: () => messages.t('feature.description'),
    // 内置功能：常开，「功能与插件」页不列（宿主清单同样标为 always_on）
    alwaysOn: true,
    chatSummary: Section,
    sidePanelTab: {
      component: Panel,
      icon: IconBooks,
      title: () => messages.t('title'),
      surfaces: ['side'],
      minWidth: 320,
      singleton: true,
      // 只从卡片的「查看全部」打开，不进右栏的新建菜单；标签显示当前会话的来源，不存内容
      create: { label: () => messages.t('title'), available: () => false, data: () => ({}) },
      persist: { save: () => ({}), restore: () => ({}) },
    },
  })
}

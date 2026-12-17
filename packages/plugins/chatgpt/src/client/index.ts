import type { Context } from 'cordis'
import type {} from '@ftai/plugin-sdk/features'
import { preferences } from '@ftai/plugin-sdk/app'
import { provideSubscriptionRemote, registerSubscriptionProvider, type SubscriptionProvider } from '@ftai/plugin-sdk-internal/app'
import enMeta from '../../locale/en.json'
import zhMeta from '../../locale/zh-CN.json'
import enUS from './i18n/en-US.ts'
import zhCN from './i18n/zh-CN.ts'
import { createRuntime } from './runtime.ts'
import { createViews } from './views.tsx'

export const name = '@ftai/plugin-chatgpt'
export const inject = ['ftaiFeatures', 'remote']

export function apply(ctx: Context) {
  provideSubscriptionRemote(ctx, 'chatgpt')
  const messages = ctx.ftaiFeatures.createMessageScope({
    'zh-CN': { ...zhCN, feature: zhMeta.meta },
    'en-US': { ...enUS, feature: enMeta.meta },
  })
  ctx.inject(['remote.chatgpt'], scope => {
    const runtime = createRuntime(scope.remote, preferences('chatgpt'))
    const { Overlay, ...views } = createViews(runtime, messages)
    const provider: SubscriptionProvider = {
      provider: 'chatgpt',
      isReady: runtime.isReady,
      isAvailable: runtime.isAvailable,
      subscribe: runtime.subscribe,
      detailTitle: () => messages.t('title'),
      pickerLabel: () => messages.t('picker'),
      ...views,
    }
    scope.ftaiFeatures.register({
      id: 'chatgpt',
      name: () => messages.t('feature.title'),
      description: () => messages.t('feature.description'),
      alwaysOn: true,
      overlay: Overlay,
    })
    scope.effect(() => registerSubscriptionProvider(provider), 'chatgpt: subscription provider')
    scope.effect(() => {
      runtime.connect()
      return runtime.dispose
    }, 'chatgpt: account status')
  })
}

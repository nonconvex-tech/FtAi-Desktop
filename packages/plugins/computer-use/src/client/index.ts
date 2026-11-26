/**
 * 界面一半：把电脑操控的设置页挂到「功能与插件」页那一行，在对话「来源」卡片里列出本对话已允许的应用。
 *
 * 后端是 Rust 宿主的核心插件 `ftai-plugin-computer-use`，remote 命名空间 `ftaiComputerUse`
 * 由应用的桥挂上。这一行默认关着，用户在「功能与插件」页打开后两半一起启用，设置页出现在
 * 那一行的详情里。
 */
import type { Context } from 'cordis'
import type {} from '@ftai/plugin-sdk/features'
import { createLogger } from '@ftai/plugin-sdk/app'
import { track } from '@ftai/plugin-sdk-internal/app'
import { IconHandClick } from '@tabler/icons-react'
import type { ClientRemote } from '@ftai/plugin-sdk/remote'
import type { ComputerUseHostRemote } from './host-remote.ts'
import zhCN from './i18n/zh-CN.ts'
import enUS from './i18n/en-US.ts'
import zhMeta from '../../locale/zh-CN.json'
import enMeta from '../../locale/en.json'
import { createComputerUseRuntime } from './react/runtime.ts'
import { createSettings } from './react/Settings.tsx'
import { createSessionGrants } from './react/SessionGrants.tsx'

export const name = '@ftai/plugin-computer-use'
export const inject = ['ftaiFeatures', 'remote']

export function apply(ctx: Context) {
  const messages = ctx.ftaiFeatures.createMessageScope({
      'zh-CN': { ...zhCN, feature: zhMeta.meta },
      'en-US': { ...enUS, feature: enMeta.meta },
    }),
    logger = createLogger('computer-use')
  // 设置页与「来源」卡片的区块都与 remote 一起挂：没有 `remote.ftaiComputerUse` 时不注册，避免出现永远读不到状态的空页。
  ctx.inject(['remote.ftaiComputerUse'], (scope) => {
    const port = scope.get('remote.ftaiComputerUse') as unknown as ComputerUseHostRemote,
      streams = scope.get('remote') as unknown as ClientRemote,
      report = (event: string, properties?: Parameters<typeof track>[2]) => track('computer-use', event, properties),
      runtime = createComputerUseRuntime(port, logger.warn, report),
      sessionGrants = createSessionGrants(port, streams, messages, logger.warn, report)
    scope.effect(() => () => runtime.dispose(), 'computer-use: React state')
    scope.effect(
      () =>
        scope.ftaiFeatures.register({
          id: 'computer-use',
          name: () => messages.t('feature.title'),
          description: () => messages.t('feature.description'),
          settings: {
            label: () => messages.t('title'),
            icon: IconHandClick,
            group: 'integrations',
            order: 50,
            component: createSettings(runtime, messages),
          },
          // 对话「来源」卡片里的「电脑操控」区块：本对话已允许的应用，逐个撤销
          chatSummary: sessionGrants.Section,
          // 常驻的全局浮层，不画任何东西：撤销的结果回来时区块可能已随切会话卸掉，由它弹撤销失败的提示
          overlay: sessionGrants.FailureNotices,
        }),
      'computer-use: feature',
    )
  })
}

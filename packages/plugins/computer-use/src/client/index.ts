/**
 * 界面一半：把电脑操控的设置页挂到「功能与插件」页那一行，在对话「来源」卡片里列出本对话已允许的应用，
 * 把电脑操控这一路的画面源交给画中画（`viewSource`，契约 2.7 起），并在菜单栏图标菜单里放「电脑操控」一块（`trayMenu`，契约 2.8 起）。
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
import { createCursorSettingRuntime } from './react/cursor-setting.ts'
import { createSettings } from './react/Settings.tsx'
import { createSessionGrants } from './react/SessionGrants.tsx'
import { createComputerUseViewSource, type ViewDecoder, type ViewFrame } from './view-source.ts'
import { createComputerUseTrayMenu } from './tray-menu.ts'

/**
 * 画中画的解码器：WebCodecs 的 `VideoDecoder`（Electron 里有，硬件解码 H.264）。编码数据由画面源解成字节后
 * 包成 `EncodedVideoChunk` 交进去；解出的 `VideoFrame` 交给画面源画到画布上。按低延迟配置：小窗只要最新的画面。
 */
function createVideoDecoder(init: { output(frame: ViewFrame): void; error(error: unknown): void }): ViewDecoder {
  const decoder = new VideoDecoder({ output: (frame) => init.output(frame), error: (error) => init.error(error) })
  return {
    configure: (config) => decoder.configure({ ...config, optimizeForLatency: true }),
    decode: (chunk) => decoder.decode(new EncodedVideoChunk({ type: chunk.type, timestamp: chunk.timestamp, data: chunk.data })),
    close: () => {
      if (decoder.state !== 'closed') decoder.close()
    },
  }
}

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
      cursor = createCursorSettingRuntime(port, logger.warn),
      sessionGrants = createSessionGrants(port, streams, messages, logger.warn, report),
      viewSource = createComputerUseViewSource({ remote: port, createDecoder: createVideoDecoder, warn: logger.warn }),
      // 托盘里的一块随 remote 一起建：它一建好就订阅宿主的占用，插件停用或 remote 撤掉时由下面的 effect 停掉
      trayMenu = createComputerUseTrayMenu({ remote: port, streams, messages, warn: logger.warn })
    scope.effect(() => () => runtime.dispose(), 'computer-use: React state')
    scope.effect(() => () => cursor.dispose(), 'computer-use: cursor setting state')
    scope.effect(() => () => trayMenu.dispose(), 'computer-use: tray menu state')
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
            component: createSettings(runtime, messages, cursor),
          },
          // 对话「来源」卡片里的「电脑操控」区块：本对话已允许的应用，逐个撤销
          chatSummary: sessionGrants.Section,
          // 常驻的全局浮层，不画任何东西：撤销的结果回来时区块可能已随切会话卸掉，由它弹撤销失败的提示
          overlay: sessionGrants.FailureNotices,
          // 画中画：被操控的窗口的实时画面与光标；随这一份注册登记进画中画、随撤销移除
          viewSource,
          // 菜单栏图标菜单最上面的「电脑操控」：停止正在操控的应用、打开那个对话（会话项的文字与点击归应用）
          trayMenu,
        }),
      'computer-use: feature',
    )
  })
}

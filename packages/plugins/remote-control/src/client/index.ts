import type { RemoteControlRemote } from './host-remote.ts'
/** 连接、审批与手机会话仍由宿主管理；界面只镜像本代状态流。 */
import type { Context } from 'cordis'
import type {} from '@ftai/plugin-sdk/remote'
import type {} from '@ftai/plugin-sdk/features'
import type { ClientRemote, RemoteResult } from '@ftai/plugin-sdk/remote'
import { createLogger } from '@ftai/plugin-sdk/app'
import { track } from '@ftai/plugin-sdk-internal/app'
import type { RemoteControlState } from './host-types.ts'
import { createRemoteControl, type DevicesPageView } from './react/runtime.ts'
import { createPairingDialog } from './react/PairingDialog.tsx'
import { createRailEntry } from './react/RailEntry.tsx'
import { createDevicesPage } from './react/DevicesPage.tsx'
import { createSettings } from './react/Settings.tsx'
import { IconDevices } from '@tabler/icons-react'
import zhCN from './i18n/zh-CN.ts'
import enUS from './i18n/en-US.ts'
import zhMeta from '../../locale/zh-CN.json'
import enMeta from '../../locale/en.json'

/** 设备页的三个视图及其工具栏标题键；新增视图只改这里。 */
const PAGE_VIEW_TITLES = {
  main: 'center.title',
  add: 'addPage.title',
  addServer: 'addServer.title',
} as const satisfies Record<DevicesPageView, string>
const isPageView = (key: string): key is DevicesPageView => Object.keys(PAGE_VIEW_TITLES).includes(key)

export const name = '@ftai/plugin-remote-control'
export const inject = ['ftaiFeatures', 'remote']
export function apply(ctx: Context) {
  // 包的 meta 里另有给应用看的开启说明（`enableNotice`，是数组），界面一半只用名称与说明
  const messages = ctx.ftaiFeatures.createMessageScope({
    'zh-CN': { ...zhCN, feature: { title: zhMeta.meta.title, description: zhMeta.meta.description } },
    'en-US': { ...enUS, feature: { title: enMeta.meta.title, description: enMeta.meta.description } },
  })
  const logger = createLogger('remote-control')
  const runtime = createRemoteControl(
    () => ctx.ftaiFeatures.invalidate(),
    logger.warn,
    (event, properties) => track('remote-control', event, properties),
  )
  ctx.ftaiFeatures.register({
    id: 'remote-control',
    name: () => messages.t('feature.title'),
    description: () => messages.t('feature.description'),
    // 「设备」专属页：单向开关关闭时仍需管理本机接入的远程设备，因此不替换为通用关闭页
    view: {
      component: createDevicesPage(runtime, messages),
      renderWhenOff: true,
      toolbar: () => {
        const title = messages.t(PAGE_VIEW_TITLES[runtime.getSnapshot().pageView])
        return { title: () => title }
      },
      history: {
        current: () => runtime.getSnapshot().pageView,
        restore: (key) => {
          runtime.setPageView(isPageView(key) ? key : 'main', { notify: false })
        },
        isRestorable: isPageView,
      },
    },
    railFooter: createRailEntry(runtime, messages),
    overlay: createPairingDialog(runtime, messages),
    // 这一行的详情页：应用在最前面放的启用开关就是「允许远程控制这台电脑」，插件的设置页在它后面（配对方式）
    settings: { label: () => messages.t('title'), icon: IconDevices, group: 'integrations', order: 50, component: createSettings(runtime, messages) },
    sessionDriver: { drives: runtime.drives },
  })
  ctx.effect(() => () => runtime.dispose(), 'remote-control: React state')

  ctx.inject(['remote.ftaiRemoteControl'], (scope) => {
    async function unwrap<T>(pending: Promise<RemoteResult<T>>) {
      const result = await pending
      if (!result.ok) throw new Error(result.error.code)
      return result.value
    }
    const host = scope.get('remote.ftaiRemoteControl') as unknown as RemoteControlRemote
    scope.effect(
      () =>
        runtime.bind({
          turnOn: (pairing) => unwrap(host.turnOn(pairing)),
          turnOff: () => unwrap(host.turnOff()),
          setPairing: (pairing) => unwrap(host.setPairing(pairing)),
          respondPairing: (id, code) => unwrap(host.respondPairing(id, code)),
          revokeDevice: (id) => unwrap(host.revokeDevice(id)),
          disconnectConnection: (connectionId) => unwrap(host.disconnectConnection(connectionId)),
          setPermissionMode: (mode) => unwrap(host.setPermissionMode(mode)),
          entryCode: () => unwrap(host.entryCode()),
          watch(handler, failed) {
            const stream = (scope.get('remote') as unknown as ClientRemote).$stream<RemoteControlState>({
              name: 'ftai-remote-control',
              open: (signal) => host.watch(signal),
              ended: () => new Error('ftai-remote-control state stream ended'),
            })
            let disposed = false
            void (async () => {
              for await (const frame of stream) {
                if (disposed) return
                handler(frame.value)
                if (!disposed) frame.accept()
              }
            })().catch((error) => {
              if (!disposed) failed(error)
            })
            // 先屏蔽迟到帧，再撤销宿主订阅；连不连由这一行的开关决定，与有没有订阅无关。
            return () => {
              if (disposed) return
              disposed = true
              void stream.dispose().catch((error) => logger.warn('failed to dispose state stream', error))
            }
          },
        }),
      'remote-control: remote state',
    )
  })
}

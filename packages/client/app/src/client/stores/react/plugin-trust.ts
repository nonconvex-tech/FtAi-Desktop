import { createStore } from 'zustand/vanilla'
import {
  InvalidTrustedHostError,
  type Capability,
  type GrantAnswer,
  type GrantRequest,
  type PluginTrust,
  type PluginTrustService,
} from '@/services/plugin-trust.service'
import type { NoticeController } from './notices'
import { logger } from '@/lib/logger'

/** 一次修改的结果：`invalid` 是可信 Host 的写法不对（由输入框就地提示，不弹主界面提示）。 */
export type PluginTrustChange = 'saved' | 'invalid' | 'failed'

/**
 * 「插件权限」在界面的投影（docs/rust-host/plugin-capabilities.md）：
 * - 设置：进「功能与插件」页时读一次宿主的设置，每次修改用宿主答的设置换掉本地的，不在本地猜结果。一次只改一项：改的过程中
 *   按钮禁用，免得两次修改的答复先后颠倒。
 * - 授权请求（切到完全访问、FTShare 令牌）：应用启动后一直跟随（宿主据此知道有桌面端在等着，没人跟随时直接不放行），界面按到达
 *   顺序一次弹一个。
 */
export function createPluginTrust(
  service: PluginTrustService,
  notices: NoticeController,
  t: (key: string, params?: Record<string, unknown>) => string,
) {
  const store = createStore(() => ({
    /** 还没读到（或读取失败）时为 null，页面不显示这几组。 */
    trust: null as PluginTrust | null,
    busy: false,
    /** 等用户答的请求，按到达顺序；界面只弹第一条。 */
    requests: [] as GrantRequest[],
    /** 正在答的请求，答复回来之前按钮禁用。 */
    answering: null as string | null,
  }))
  let stop: (() => void) | undefined
  let disposed = false

  async function change(action: () => Promise<PluginTrust>, done: string): Promise<PluginTrustChange> {
    if (disposed || store.getState().busy) return 'failed'
    store.setState({ busy: true })
    try {
      const trust = await action()
      if (!disposed) {
        store.setState({ trust })
        notices.showNotice('success', done)
      }
      return 'saved'
    } catch (error) {
      if (error instanceof InvalidTrustedHostError) return 'invalid'
      logger.warn('[react:plugin-trust] change failed', error)
      if (!disposed) notices.showNotice('error', t('settings.pluginManager.trust.saveFailed'))
      return 'failed'
    } finally {
      if (!disposed) store.setState({ busy: false })
    }
  }

  async function refresh() {
    try {
      const trust = await service.read()
      if (!disposed) store.setState({ trust })
    } catch (error) {
      logger.warn('[react:plugin-trust] read failed', error)
    }
  }

  return {
    store,
    refresh,
    /** 给插件一项危险的能力：审批卡上的「以后让它代答」。卡片自己批准这一次，这里只记授权。 */
    async grant(plugin: string, capability: Capability): Promise<boolean> {
      try {
        const trust = await service.grant(plugin, capability)
        if (!disposed) store.setState({ trust })
        return true
      } catch (error) {
        logger.warn('[react:plugin-trust] grant failed', error)
        if (!disposed) notices.showNotice('error', t('settings.pluginManager.trust.saveFailed'))
        return false
      }
    },
    /** 撤销一条授权；按用户记的（FTShare 令牌）带上是哪位用户的。 */
    revoke: (plugin: string, capability: Capability, user?: string) => change(
      () => service.revokeGrant(plugin, capability, user),
      t('settings.pluginManager.trust.revoked', { plugin }),
    ),
    addHost: (host: string) => change(() => service.addTrustedHost(host), t('settings.pluginManager.trust.added', { host: host.trim() })),
    removeHost: (host: string) => change(() => service.removeTrustedHost(host), t('settings.pluginManager.trust.removed', { host })),
    /** 答一条授权请求；答「以后都允许」后重读设置，「插件权限」组随之列出这条授权。 */
    async answer(id: string, answer: GrantAnswer) {
      if (disposed || store.getState().answering !== null) return
      store.setState({ answering: id })
      try {
        await service.answerGrantRequest(id, answer)
        if (answer === 'always') await refresh()
      } catch (error) {
        logger.warn('[react:plugin-trust] answer failed', error)
        if (!disposed) notices.showNotice('error', t('settings.pluginManager.trust.saveFailed'))
      } finally {
        if (!disposed) store.setState({ answering: null })
      }
    },
    connect() {
      if (disposed || stop) return
      stop = service.watchGrantRequests((requests) => {
        if (!disposed) store.setState({ requests })
      })
    },
    dispose() {
      disposed = true
      stop?.()
      stop = undefined
    },
  }
}

export type ReactPluginTrust = ReturnType<typeof createPluginTrust>

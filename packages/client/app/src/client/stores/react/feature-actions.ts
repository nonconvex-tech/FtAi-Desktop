import type { FeatureActions } from '@ftai/plugin-sdk/app'
import { pluginWebLink } from '@/lib/plugin-web-link'
import type { ReactApplication } from './application'
import type { ReactShell } from './shell'
import type { FeatureRegistration } from './features'

/** 插件操作只暴露业务语义；跨 store 的导航与通知编排仍归状态层，句柄绑定注册对象。 */
export function createFeatureActions(
  app: ReactApplication,
  shell: ReactShell,
  registration: FeatureRegistration | undefined,
  owner: object,
  mounted: () => boolean,
): FeatureActions {
  const registered = () =>
    !!registration &&
    app.store.getState().phase === 'ready' &&
    shell.features.registry.store
      .getState()
      .registrations.includes(registration)
  const active = () => mounted() && registered()
  const identity = () => {
    const user = app.identity.getState().account?.user
    return `${user?.id ?? ''}:${user?.activeCompanyId ?? ''}`
  }
  return {
    openView() {
      if (
        !active() ||
        !registration?.feature.view ||
        !shell.features.canOpen(registration)
      )
        return false
      return shell.openView(registration.feature.id)
    },
    openSettings() {
      if (!active() || !registration || !shell.features.canOpenSettings(registration)) return false
      return shell.openSettings(registration.feature.id)
    },
    openMode(id) {
      return active() && shell.openMode(id)
    },
    async openSession(id) {
      if (!active()) return false
      const account = identity()
      if (!app.chatNavigation.openSession(id, { readOnlyArchived: true })) return false
      const loaded = await app.chat.ensureHistory(id)
      // 导航会主动卸载发起它的知识/设置页，这种卸载不等于导航失败；只在本次定位仍有效时交接焦点。
      // 旧句柄在卸载后不能再发起操作，已开始的等待也不能跨账号、注册代际或用户后来的选择写回。
      if (
        !registered() ||
        identity() !== account ||
        !loaded ||
        !app.isSessionVisible(id)
      )
        return false
      if (!app.workspace.getSession(id)?.archived) app.threads.requestFocus(id)
      return true
    },
    async openInSidePanel(url) {
      const href = pluginWebLink(url)
      if (!active()) return
      shell.openHome()
      if (
        !app.workspace.store.getState().currentSessionId &&
        !app.chatNavigation.newChat()
      )
        throw new Error('openUnavailable')
      if (!shell.panels.openBrowser(undefined, href))
        throw new Error('openUnavailable')
    },
    notify(notification) {
      return active()
        ? app.foundation.notifications.notifyFeature(
            owner,
            notification,
            active,
          )
        : Promise.resolve(false)
    },
  }
}

import type { FeatureActions } from '@ftai/plugin-sdk/app'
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
    return JSON.stringify([user?.id ?? null, user?.activeCompanyId ?? null])
  }
  return {
    openView() {
      if (
        !active() ||
        !registration?.feature.view ||
        !shell.features.canOpen(registration)
      )
        return false
      shell.openView(registration.feature.id)
      return (
        shell.features.store.getState().view ===
        `feature:${registration.feature.id}`
      )
    },
    openSettings() {
      if (!active() || !registration || !shell.features.canOpenSettings(registration)) return false
      shell.openSettings(registration.feature.id)
      return (
        shell.store.getState().settingsOpen &&
        shell.features.store.getState().settings ===
          `feature:${registration.feature.id}`
      )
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
      const parsed = new URL(url)
      if (!['http:', 'https:'].includes(parsed.protocol))
        throw new Error('unsupported_protocol')
      if (!active()) return
      shell.openHome()
      if (
        !app.workspace.store.getState().currentSessionId &&
        !app.chatNavigation.newChat()
      )
        throw new Error('openUnavailable')
      if (!shell.panels.openBrowser('side', undefined, parsed.href))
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

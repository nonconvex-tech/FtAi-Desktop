import { createStore } from 'zustand/vanilla'
import { createLifetime } from '@/lib/lifetime'
import { featureKey } from '@/lib/feature-ids'
import { isMac } from '@/lib/platform-info'
import { isValidCombo } from '@/lib/keybinding-utils'
import { logger } from '@/lib/logger'
import { latestTurnScheduled } from '@/lib/agent-view/agent-view-source'
import type { ReactApplication } from './application'
import { connectFeatureViewSources } from './agent-view-features'
import { connectFeatureTrayMenus } from './tray-features'
import type { FeatureRegistry, FeatureRegistration, InstalledCommand } from './features'

/** 应用拥有启动钩子与命令的实际资源；StrictMode 的组件 effect 不创建或撤销它们。 */
export function createFeatureHost(registry: FeatureRegistry, application: ReactApplication) {
  const lifetime = createLifetime(error => logger.error('[react:features] cleanup failed', error))
  const running = new Map<FeatureRegistration, () => void>()
  const commands = new Map<string, { command: InstalledCommand; remove(): void }>()
  const store = createStore<{ view: `feature:${string}` | null; settings: `feature:${string}` | null; revision: number }>(() => ({ view: null, settings: null, revision: 0 }))
  let started = false, syncing = false, dirty = false
  const internal = () => application.identity.getState().account?.internal ?? false
  const canOpen = (registration: FeatureRegistration) => !registration.feature.view?.internal || internal()
  // 设置可以没有一级视图；所有入口按设置自身的约束判断，不能借用 view.internal。
  const canOpenSettings = ({ feature }: FeatureRegistration) => !!feature.settings && (!feature.settings.internal || internal())
  function guarded(action: () => void, id: string) {
    try { action() } catch (error) { logger.error('[react:features] lifecycle failed', { id, error }) }
  }
  function sync() {
    if (lifetime.disposed) return
    if (syncing) { dirty = true; return }
    syncing = true
    try { do {
      dirty = false
      const snapshot = registry.store.getState(), current = new Set(snapshot.registrations)
      for (const [registration, cleanup] of running) if (!current.has(registration)) {
        running.delete(registration); guarded(cleanup, registration.feature.id)
      }
      for (const registration of snapshot.registrations) {
        if (lifetime.disposed) break
        const setup = registration.feature.setup
        if (!setup || running.has(registration)) continue
        // 先占位再调用外部钩子，防止 setup 同步撤销/重新注册时被重复执行。
        running.set(registration, () => {})
        let cleanup = () => {}
        guarded(() => { cleanup = setup() }, registration.feature.id)
        if (lifetime.disposed || !registry.store.getState().registrations.includes(registration)) {
          running.delete(registration); guarded(cleanup, registration.feature.id)
        } else running.set(registration, cleanup)
      }
      // setup 可同步修改注册表，命令必须从最新快照接线，不能复活已经被撤销的动作。
      if (lifetime.disposed) return
      const latest = registry.store.getState()
      const stillRegistered = (command: { key: string; registration: unknown }) => registry.store.getState().commands.some(candidate => candidate.key === command.key && candidate.registration === command.registration)
      for (const [key, entry] of commands) if (!latest.commands.some(command => command.key === key && command.registration === entry.command.registration)) {
        entry.remove(); commands.delete(key)
      }
      for (const command of latest.commands) if (!commands.has(command.key)) {
        const available = () => stillRegistered(command) && (command.available?.() ?? true)
        try {
          let keys = command.shortcut ? (isMac ? command.shortcut.mac : command.shortcut.other) : undefined
          // 错误的默认键只影响按键，不让一个本可从菜单执行的命令变成死入口。
          if (keys !== undefined && !isValidCombo(keys)) {
            logger.error('[react:features] invalid command shortcut; ignored', { key: command.key, shortcut: keys }); keys = undefined
          }
          const remove = application.foundation.keybindings.registerAction(command.key, () => command.run(), keys, available)
          commands.set(command.key, { command, remove })
        } catch (error) { logger.error('[react:features] command rejected', { key: command.key, error }) }
      }
      const state = store.getState()
      store.setState({
        view: latest.registrations.some(registration => featureKey(registration.feature.id) === state.view && registration.feature.view && canOpen(registration)) ? state.view : null,
        settings: latest.registrations.some(registration => featureKey(registration.feature.id) === state.settings && canOpenSettings(registration)) ? state.settings : null,
        revision: state.revision + 1,
      })
      application.foundation.setFeatureCommands(latest.commands.flatMap(command => {
        try { return commands.get(command.key)?.command.registration === command.registration && command.appMenu && (command.available?.() ?? true) ? [{ key: command.key, label: command.label(), placement: command.appMenu }] : [] }
        catch (error) { logger.error('[react:features] command availability failed', { key: command.key, error }); return [] }
      }))
    } while (dirty && !lifetime.disposed) } finally { syncing = false }
  }
  function dispose() {
    if (lifetime.disposed) return
    lifetime.dispose()
    for (const entry of commands.values()) entry.remove()
    commands.clear()
    for (const [registration, cleanup] of [...running].reverse()) { running.delete(registration); guarded(cleanup, registration.feature.id) }
    application.foundation.setFeatureCommands([])
    store.setState({ view: null, settings: null, revision: store.getState().revision + 1 })
  }
  return {
    registry, store, canOpen, canOpenSettings,
    /** 由真实 DOM 的首次挂载通知；重复 ref、StrictMode 与普通状态更新均不重复启动。 */
    start() {
      if (started || lifetime.disposed) return
      if (['failed', 'disposed'].includes(application.store.getState().phase)) { dispose(); return }
      started = true
      lifetime.add(application.sending.gate.attach(registry))
      lifetime.add(application.interactions.addDriver(sessionId => registry.store.getState().registrations.some(({ feature }) => feature.sessionDriver?.drives(sessionId))))
      // 画中画：插件给的画面源登记进画中画；无人值守按这个会话最近一轮判断（插件的卡片不带轮次）。
      lifetime.add(connectFeatureViewSources(registry, application.agentView, sessionId => latestTurnScheduled(application.workspace.messages.get(sessionId))))
      // 托盘：插件给的块登记进应用的托盘，随功能撤销移除；点击事件由应用自己订阅。
      lifetime.add(connectFeatureTrayMenus(registry, application.foundation))
      // 应用初始化/渲染失败同样结束插件运行资源，不能只等外层正常卸载。
      lifetime.add(application.store.subscribe(state => { if (state.phase === 'failed' || state.phase === 'disposed') dispose() }))
      lifetime.add(registry.store.subscribe(sync))
      lifetime.add(application.identity.subscribe(sync))
      lifetime.add(application.foundation.messages.subscribe(sync))
      sync()
    },
    openView(id: string) {
      if (lifetime.disposed) return false
      const registration = registry.store.getState().registrations.find(({ feature }) => feature.id === id && feature.view)
      if (!registration || !canOpen(registration)) return false
      guarded(() => registration.feature.view?.onOpen?.(), id)
      if (!registry.store.getState().registrations.includes(registration) || !canOpen(registration)) return false
      store.setState({ view: featureKey(id) }); return true
    },
    openSettings(id: string) {
      if (lifetime.disposed || !registry.store.getState().registrations.some(registration => registration.feature.id === id && canOpenSettings(registration))) return false
      store.setState({ settings: featureKey(id) }); return true
    },
    /**
     * 声明了这个外部应用（`externalApp.profile`）的功能：名称，与能打开时它的视图 id（没有视图或打不开时为 null）。
     * 没有功能声明它、或取名称抛错时为 null，界面改用 profile 名。同一 profile 有几个功能声明时取先注册的。
     */
    externalApp(profile: string): { name: string; view: string | null } | null {
      if (lifetime.disposed) return null
      const registration = registry.store.getState().registrations.find(({ feature }) => feature.externalApp?.profile === profile)
      if (!registration) return null
      try {
        return { name: registration.feature.name(), view: registration.feature.view && canOpen(registration) ? registration.feature.id : null }
      } catch (error) {
        logger.error('[react:features] external app name failed', { id: registration.feature.id, error })
        return null
      }
    },
    closeView() { if (!lifetime.disposed) store.setState({ view: null }) },
    closeSettings() { if (!lifetime.disposed) store.setState({ settings: null }) },
    dispose,
  }
}
export type FeatureHost = ReturnType<typeof createFeatureHost>

import { createMessages } from '@/i18n/react'
import type { LocalePreference } from '@/i18n/locale'
import { createLifetime } from '@/lib/lifetime'
import { logger } from '@/lib/logger'
import { isFeatureKeybinding, type KeybindingId } from '@/lib/keybinding-utils'
import type { AppearanceService } from '@/services/appearance.service'
import type { appMenuService, AppMenuCommand, TraySession } from '@/services/app-menu.service'
import type { NotificationService } from '@/services/notification.service'
import type { PersistenceService } from '@/types/persistence'
import { createPreferences } from './preferences'
import { createKeybindings } from './keybindings'
import { createNotices } from './notices'
import { createNotifications } from './notifications'

export interface FoundationServices {
  persistence: PersistenceService
  appearance: AppearanceService
  menu: Pick<typeof appMenuService, 'sync' | 'syncTray' | 'syncSettingsAccelerator' | 'onOpenSettings' | 'onNewChat' | 'onOpenFolder' | 'onRunCommand' | 'onZoomIn' | 'onZoomOut' | 'onZoomReset' | 'onTraySessionOpen' | 'onCloseTabOrWindow'> & Partial<Pick<typeof appMenuService, 'onLogOut'>>
  notifications: NotificationService
  /** 真正退出应用：关窗会被主进程拦成收进托盘，退出必须走主进程 app.quit。 */
  quit?: () => Promise<void>
  /** 入口同步插件的私有文案作用域；状态层不引用服务语言桥或视图模块。 */
  onLocaleChange?: (preference: LocalePreference) => void
}

/** 国际化与基础交互的接线入口；业务菜单动作由各视图状态登记。 */
export function createFoundation(services: FoundationServices, traySessions: () => TraySession[] | null = () => null) {
  const lifetime = createLifetime(error => logger.error('[react:foundation] cleanup failed', error))
  const messages = createMessages()
  const preferences = createPreferences(services.persistence, services.appearance, messages)
  const keybindings = createKeybindings(services.persistence)
  const notices = createNotices()
  const notifications = createNotifications(services.notifications)
  lifetime.add(() => messages.dispose())
  lifetime.add(() => preferences.dispose())
  lifetime.add(() => keybindings.dispose())
  lifetime.add(() => notices.dispose())
  lifetime.add(() => notifications.dispose())
  let ready: Promise<void> | undefined
  let hydrated = false
  // 原生菜单和 accelerator 都是异步 IPC：串行等待旧请求落定，避免旧语言/键位晚返回盖掉新值。
  let menuWrites = Promise.resolve()
  let acceleratorWrites = Promise.resolve()
  let lastAccelerator: string | null | undefined
  let lastTrayKey: string | undefined
  let featureCommands: AppMenuCommand[] = []
  let chatMenu: { newChat(): void; closeTab(): void } | undefined

  async function syncTray() {
    const sessions = traySessions()
    // 目录未到齐时不拿占位空数组覆盖菜单；语言和可见字段变化才重建。
    if (lifetime.disposed || sessions === null) return
    const key = JSON.stringify([messages.locale(), sessions])
    if (key === lastTrayKey) return
    await services.menu.syncTray(sessions)
    lastTrayKey = key
  }

  function syncMenus() {
    menuWrites = menuWrites.then(async () => {
      if (lifetime.disposed) return
      await services.menu.sync(featureCommands)
      if (!lifetime.disposed) await syncTray()
    }).catch(error => { if (!lifetime.disposed) logger.warn('[react:foundation] menu sync failed', error) })
  }
  function syncAccelerator() {
    const state = keybindings.store.getState()
    const accelerator = state.recording ? null : state.effective.get('toggleSettings') ?? null
    if (accelerator === lastAccelerator) return
    lastAccelerator = accelerator
    acceleratorWrites = acceleratorWrites.then(async () => {
      if (!lifetime.disposed) await services.menu.syncSettingsAccelerator(accelerator)
    }).catch(error => { if (!lifetime.disposed) logger.warn('[react:foundation] accelerator sync failed', error) })
  }

  return {
    messages, preferences, keybindings, notices, notifications,
    attachChatMenu(actions: NonNullable<typeof chatMenu>) {
      if (chatMenu) throw new Error('chat_menu_already_attached')
      chatMenu = actions
      return () => { if (chatMenu === actions) chatMenu = undefined }
    },
    setFeatureCommands(commands: AppMenuCommand[]) {
      if (lifetime.disposed || JSON.stringify(commands) === JSON.stringify(featureCommands)) return
      featureCommands = commands
      if (hydrated) syncMenus()
    },
    refreshTray() {
      if (!hydrated || lifetime.disposed) return
      menuWrites = menuWrites.then(syncTray).catch(error => { if (!lifetime.disposed) logger.warn('[react:foundation] tray sync failed', error) })
    },
    connect(): Promise<void> {
      if (ready || lifetime.disposed) return ready ?? Promise.resolve()
      try {
        const syncLocale = () => {
          services.onLocaleChange?.(messages.getSnapshot().preference)
          if (hydrated) syncMenus()
        }
        syncLocale()
        lifetime.add(messages.subscribe(syncLocale))
        const preferencesReady = preferences.connect()
        const keysReady = keybindings.connect()
        notifications.connect()
        lifetime.add(keybindings.registerAction('zoomIn', () => preferences.setZoom(preferences.store.getState().zoomFactor + 0.1)))
        lifetime.add(keybindings.registerAction('zoomOut', () => preferences.setZoom(preferences.store.getState().zoomFactor - 0.1)))
        lifetime.add(keybindings.registerAction('zoomReset', () => preferences.setZoom(1)))
        // 非 macOS 文件菜单的「退出」与 mod+q 都经这个动作；macOS 原生 Quit 菜单由主进程直接处理。
        const quit = services.quit
        if (quit) lifetime.add(keybindings.registerAction('quitApp', () => {
          void quit().catch(error => logger.warn('[react:foundation] quit failed', error))
        }))
        lifetime.add(services.menu.onOpenSettings(() => { keybindings.run('toggleSettings') }))
        // 原生菜单是显式导航，可退出设置；键盘动作仍由 shell 的可用性守卫决定。
        lifetime.add(services.menu.onNewChat(() => { if (!lifetime.disposed) chatMenu?.newChat() }))
        lifetime.add(services.menu.onTraySessionOpen(id => { if (!lifetime.disposed) notifications.target(id) }))
        lifetime.add(services.menu.onCloseTabOrWindow(() => { if (!lifetime.disposed) chatMenu?.closeTab() }))
        lifetime.add(services.menu.onOpenFolder(() => { keybindings.run('openFolder') }))
        lifetime.add(services.menu.onRunCommand(id => {
          if (typeof id === 'string' && isFeatureKeybinding(id as KeybindingId)) keybindings.run(id as KeybindingId)
        }))
        lifetime.add(services.menu.onZoomIn(() => { keybindings.run('zoomIn') }))
        lifetime.add(services.menu.onZoomOut(() => { keybindings.run('zoomOut') }))
        lifetime.add(services.menu.onZoomReset(() => { keybindings.run('zoomReset') }))
        lifetime.add(keybindings.store.subscribe(() => { if (hydrated) syncAccelerator() }))
        ready = Promise.all([preferencesReady, keysReady]).then(() => {
          if (lifetime.disposed) return
          hydrated = true
          syncMenus()
          syncAccelerator()
        })
        return ready
      } catch (error) {
        lifetime.dispose()
        throw error
      }
    },
    dispose() { lifetime.dispose(); chatMenu = undefined },
  }
}

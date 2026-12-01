import { createMessages } from '@/i18n/react'
import type { LocalePreference } from '@/i18n/locale'
import { createLifetime } from '@/lib/lifetime'
import { logger } from '@/lib/logger'
import { isFeatureKeybinding, type KeybindingId } from '@/lib/keybinding-utils'
import type { AppearanceService } from '@/services/appearance.service'
import type { appMenuService, AppMenuCommand, TrayMenuSection, TraySession } from '@/services/app-menu.service'
import type { FeatureTrayItem, FeatureTrayMenu } from '@ftai/plugin-sdk/features'
import { pickTraySectionIcons } from '@shared/tray-menu'
import type { NotificationService } from '@/services/notification.service'
import type { PersistenceService } from '@/types/persistence'
import { createPreferences } from './preferences'
import { createKeybindings } from './keybindings'
import { createNotices } from './notices'
import { createNotifications } from './notifications'

export interface FoundationServices {
  persistence: PersistenceService
  appearance: AppearanceService
  menu: Pick<typeof appMenuService, 'sync' | 'syncTray' | 'syncSettingsAccelerator' | 'onOpenSettings' | 'onNewChat' | 'onOpenFolder' | 'onRunCommand' | 'onZoomIn' | 'onZoomOut' | 'onZoomReset' | 'onTraySessionOpen' | 'onTraySectionItem' | 'onCloseTabOrWindow'> & Partial<Pick<typeof appMenuService, 'onLogOut'>>
  notifications: NotificationService
  /** 真正退出应用：关窗会被主进程拦成收进托盘，退出必须走主进程 app.quit。 */
  quit?: () => Promise<void>
  /** 入口同步插件的私有文案作用域；状态层不引用服务语言桥或视图模块。 */
  onLocaleChange?: (preference: LocalePreference) => void
}

/** 托盘菜单里由核心给的内容（应用按宿主目录与会话状态算好）。 */
export interface TraySource {
  /** 最近会话；目录未到齐时为 null，这时不同步托盘。 */
  recent(): TraySession[] | null
  /** 「运行中」的会话，最近开始的在前。 */
  running(): TraySession[]
  /** 会话项文字里的标题；取不到时是「未命名对话」。 */
  title(sessionId: string): string
}

const NO_TRAY: TraySource = { recent: () => null, running: () => [], title: () => '' }

/** 插件块里的一项只拷契约字段（纯数据过 IPC）；会话项的文字由核心按会话标题生成。认不出的形状跳过。 */
function trayItem(item: FeatureTrayItem, openSession: (sessionId: string) => string): TrayMenuSection['items'][number] | null {
  if (item.kind === 'action') return { kind: 'action', id: String(item.id), label: String(item.label), enabled: item.enabled !== false }
  if (item.kind === 'session') return { kind: 'session', sessionId: String(item.sessionId), label: openSession(String(item.sessionId)) }
  return null
}

/** 国际化与基础交互的接线入口；业务菜单动作由各视图状态登记。 */
export function createFoundation(services: FoundationServices, tray: TraySource = NO_TRAY) {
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
  /**
   * 托盘里插件的块，按登记先后排（FeatureHost 按注册顺序登记）。用数组而不是按 id 的表：热替换时新旧两份可能短暂并存，
   * 各自的撤销只删自己那一份。
   */
  const traySections: { id: string; menu: FeatureTrayMenu; unsubscribe(): void }[] = []
  lifetime.add(() => {
    for (const entry of traySections.splice(0)) unsubscribeSection(entry)
  })

  function unsubscribeSection(entry: (typeof traySections)[number]) {
    try { entry.unsubscribe() } catch (error) { logger.error('[react:foundation] tray section unsubscribe failed', { id: entry.id, error }) }
  }

  /** 各块此刻的快照：插件的快照抛错时跳过它这一块并记日志，不影响别的块与最近会话。 */
  function traySectionPayload(): TrayMenuSection[] {
    const openSession = (sessionId: string) => messages.t('tray.openSession', { title: tray.title(sessionId) })
    return traySections.flatMap(({ id, menu }) => {
      try {
        const section = menu.getSnapshot()
        if (!section) return []
        return [{
          id,
          label: String(section.label),
          // 图标按契约的上限截断（个数与每个的大小），过 IPC 的载荷与下面的去重键都有上限
          icons: pickTraySectionIcons(section.icons),
          items: section.items.flatMap(item => trayItem(item, openSession) ?? []),
          emptyLabel: String(section.emptyLabel),
          // 只认原样的 true；不是时不带这个字段，主进程据此决定菜单栏图标旁的圆点
          ...(section.active === true ? { active: true } : {}),
        }]
      } catch (error) {
        logger.error('[react:foundation] tray section snapshot failed', { id, error })
        return []
      }
    })
  }

  async function syncTray() {
    const sessions = tray.recent()
    // 目录未到齐时不拿占位空数组覆盖菜单；语言和可见字段变化才重建。
    if (lifetime.disposed || sessions === null) return
    const extras = { running: tray.running(), sections: traySectionPayload() }
    const key = JSON.stringify([messages.locale(), sessions, extras])
    if (key === lastTrayKey) return
    await services.menu.syncTray(sessions, extras)
    lastTrayKey = key
  }

  function refreshTray() {
    if (!hydrated || lifetime.disposed) return
    menuWrites = menuWrites.then(syncTray).catch(error => { if (!lifetime.disposed) logger.warn('[react:foundation] tray sync failed', error) })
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
    refreshTray,
    /**
     * 登记插件在托盘里的一块（块 id 是 `feature:<功能 id>`）：快照变化时重建托盘，主进程推回的普通项点击按块 id 送到它的 `select`。
     * 返回撤销的函数，撤销时退订、这一块从托盘里消失。
     */
    addTraySection(id: string, menu: FeatureTrayMenu): () => void {
      if (lifetime.disposed) return () => {}
      const entry = { id, menu, unsubscribe: () => {} }
      traySections.push(entry)
      try { entry.unsubscribe = menu.subscribe(refreshTray) } catch (error) { logger.error('[react:foundation] tray section subscribe failed', { id, error }) }
      refreshTray()
      return () => {
        const index = traySections.indexOf(entry)
        if (index < 0) return
        traySections.splice(index, 1)
        unsubscribeSection(entry)
        refreshTray()
      }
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
        // 托盘里插件块的普通项：应用自己订阅一次（不随 FeatureHost 起停），按块 id 完全相等找到插件；认不出的谁也不通知。
        // 插件的 select 抛错只记日志，不影响之后的点击。
        lifetime.add(services.menu.onTraySectionItem(({ sectionId, itemId }) => {
          if (lifetime.disposed) return
          const entry = traySections.find(candidate => candidate.id === sectionId)
          if (!entry) return
          try { entry.menu.select(itemId) } catch (error) { logger.error('[react:foundation] tray section select failed', { id: sectionId, error }) }
        }))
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

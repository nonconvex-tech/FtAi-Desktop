import { createChatSummary, type ChatSummaryGit } from './chat-summary'
import { isHomeShown, WORK_MODE } from '@/lib/shell-place'
import { isMac } from '@/lib/platform-info'
import { createLifetime } from '@/lib/lifetime'
import { logger } from '@/lib/logger'
import type { ReactApplication } from './application'
import type { TrackingService } from '@/services/tracking.service'
import type { FeatureHost } from './feature-host'
import { createNavigation } from './navigation'
import { createRailPins } from './rail-pins'
import { createSidebar, type SidebarServices } from './sidebar'
import { createShellLayout } from './shell-layout'
import type { LayoutPreferencesService } from '@/services/layout-preferences.service'
import { createWindowChrome, type WindowChromePort } from './window-chrome'
import { createPanels } from './panels'
import { createFeatureTips, type FeatureTip } from './feature-tips'
import { createDeprecatedModelTip } from './deprecated-model-tip'
import { createShellTips } from './shell-tips'
import { openDialogs } from '@/lib/open-dialogs'
import { navigationSidebarMinWidthFor, resolveWindowResizeLayout, type WindowResizeMemory } from '@/lib/app-layout'
import type { PersistenceService } from '@/types/persistence'
import type { PanelPreferencesService } from '@/services/panel-preferences.service'

export interface ShellServices {
  window?: WindowChromePort; git?: ChatSummaryGit; layoutPreferences?: LayoutPreferencesService; panelPreferences?: PanelPreferencesService; sidebar?: SidebarServices
  /** 蓝卡提示要用的：新功能引导的清单（界面层给出）、偏好与当前版本；不给时新功能引导与不推荐模型提示都不出。 */
  tips?: { features: readonly FeatureTip[]; persistence: Pick<PersistenceService, 'get' | 'set'>; version: string }
  /** 进入功能区的埋点；不给时不上报。 */
  tracking?: Pick<TrackingService, 'trackFeatureEnter' | 'trackFeatureViewEnter'>
}

/** 窗口、布局与导航由应用实例持有；组件和 StrictMode 只订阅，不重复登记原生菜单/快捷键。 */
export function createShell(application: ReactApplication, features: FeatureHost, closeWindow: () => Promise<void> = async () => {}, services: ShellServices = {}) {
  const lifetime = createLifetime(error => logger.error('[react:shell] cleanup failed', error))
  // 当前在哪个页面：侧栏、右栏与快捷键都读它，所以最先创建、最后释放。
  const navigation = createNavigation(application, features, services.tracking, services.layoutPreferences)
  lifetime.add(() => navigation.dispose())
  const { active, history, openHome, openMode, openAutomations, openSettings, closeSettings } = navigation, place = navigation.store.getState
  // 登录、引导页盖着主界面时，快捷键与菜单不能在背后操作它。
  const shellAvailable = () => active() && (!application.accountFlow || application.accountFlow.store.getState().view === 'app')
  const chatAvailable = () => shellAvailable() && application.store.getState().phase === 'ready'
  // 不随 lifetime 释放：应用出错时外壳的其余部分都停下，界面出错页上的窗口按钮还要能用。
  const windowChrome = createWindowChrome(services.window)
  const dispose = () => { lifetime.dispose(); windowChrome.dispose() }
  const layout = createShellLayout(services.layoutPreferences)
  lifetime.add(() => layout.dispose())
  const sidebar = createSidebar(application, features, navigation, services.layoutPreferences, services.sidebar)
  lifetime.add(() => sidebar.dispose())
  const panels = createPanels(application, features, navigation, services.panelPreferences)
  const chatSummary = createChatSummary(services.layoutPreferences, services.git)
  // 图标栏上固定的功能页：用户从「更多」里固定，偏好只记本机。
  const railPins = createRailPins(services.layoutPreferences)
  lifetime.add(() => railPins.dispose())
  const tips = services.tips ? createTips(services.tips) : undefined
  lifetime.add(() => panels.dispose())
  // 窗口越过阈值时收放左右栏（照 Codex）：只看越线的那一次测量；不越线时不动，宽度不够就压窄对话区。
  // 工作区宽度就是窗口宽度，与左栏开合无关（Codex 是页面主体加上左栏当前的宽度）。
  let resizeMemory: WindowResizeMemory = { workspaceWidth: null, shellNarrow: false }
  lifetime.add(layout.store.subscribe((next, previous) => {
    if (next.rootWidth === previous.rootWidth || next.rootWidth <= 0) return
    const state = panels.store.getState(), scope = panels.current()
    const active = scope.side.find(tab => tab.id === scope.sideActive)
    const decision = resolveWindowResizeLayout(resizeMemory, {
      shellWidth: next.rootWidth,
      workspaceWidth: next.rootWidth,
      leftAvailable: next.available,
      leftOpen: next.open,
      leftAuto: layout.autoManaged(),
      rightAvailable: state.available,
      // Codex 里承载对话的标签在完整视图下不随窗口收起；我们对应的是侧聊。
      rightRetained: panels.view().full && active?.kind === 'sideChat',
    })
    resizeMemory = decision.memory
    if (decision.leftOpen !== undefined) layout.setAutoOpen(decision.leftOpen)
    if (decision.rightPanel === 'collapse') panels.autoCollapse()
    else if (decision.rightPanel === 'restore') panels.autoRestore()
  }))
  lifetime.add(application.attachMainSession(() => panels.mainSessionId()))
  lifetime.add(panels.store.subscribe((next, previous) => { if (next.mainSessionId !== previous.mainSessionId) application.mainSessionChanged() }))
  lifetime.add(application.attachPanelVisibility(id => {
    const { page, settings } = place()
    if (settings || page.kind === 'capabilities' || ((page.kind === 'feature' || page.kind === 'mode') && !panels.hosting())) return false
    const view = panels.view()
    if (id === panels.mainSessionId()) return view.main
    return view.tabs && !!view.active && application.sideChats.store.getState().tabs.get(view.active)?.sessionId === id
  }))
  lifetime.add(application.browserRuntime.attachShortcuts((action, tabId) => {
    if (!panels.view().tabs || panels.find(tabId)?.key !== panels.store.getState().scopeKey) return
    if (action === 'reload') application.browserRuntime.reload(tabId)
    else panels.shortcut(action, tabId)
  }))
  let showingScheduledNotice = false
  function showScheduledNotice() {
    const next = application.automations?.store.getState().notices[0]
    if (showingScheduledNotice || !next || lifetime.disposed || !windowChrome.store.getState().focused || application.foundation.notices.store.getState().notice) return
    showingScheduledNotice = true
    application.automations!.consumeNotice(next.key)
    application.foundation.notices.showNotice(next.status === 'completed' ? 'success' : 'error', application.foundation.messages.t(`automations.notices.${next.status}`, { name: next.names.join(application.foundation.messages.t('automations.notices.nameSeparator')) }))
    showingScheduledNotice = false
  }
  if (application.automations) lifetime.add(application.automations.store.subscribe(showScheduledNotice))
  lifetime.add(windowChrome.store.subscribe(showScheduledNotice))
  lifetime.add(application.foundation.notices.store.subscribe(showScheduledNotice))
  // 点通知、归档提示等从外壳之外发起的跳转，接到同一份导航上。
  lifetime.add(application.chatNavigation.attachOpener(openHome))
  if (application.automations) lifetime.add(application.automations.attachOpener(openAutomations))
  lifetime.add(application.sessionOperations.attachArchivedOpener(() => openSettings('archivedProjects')))
  /** 功能声明的当前模式；在「工作」模式里为 undefined。 */
  const currentMode = () => features.modeOf(place().mode)?.feature.mode
  function runMode(what: string, action: () => void) {
    try { action() } catch (error) { logger.error('[react:shell] mode action failed', { mode: place().mode, what, error }) }
  }
  /** 「新对话」：由当前模式新建，先打开它的主页面。 */
  function newChat() {
    const mode = currentMode()
    if (mode) openMode(mode.id, () => runMode('newChat', mode.newChat))
    else sidebar.newChat()
  }
  /** 搜索：「工作」模式打开搜索框；别的模式在自己的侧栏列表里搜，要先让那一列露出来。 */
  function openSearch() {
    const mode = currentMode()
    if (!mode) { sidebar.openSearch(); return }
    if (!mode.openSearch) return
    const { page } = place(), view = page.kind === 'feature' ? features.viewOf(page.id)?.feature.view : undefined
    // 这一页的列表占着整个侧栏，模式自己的列表看不见
    if (view?.context && view.contextLayout === 'replace') openMode(mode.id)
    closeSettings()
    if (!layout.store.getState().open) layout.setOpen(true)
    runMode('openSearch', mode.openSearch)
  }
  // 会话的快捷键按作用对象分三类：
  // 去别的会话（上下切换、第几条）：侧栏的会话列表在哪个页面都在，只要没被设置盖着就可用；别的模式里没有这份列表。
  const workspaceAvailable = () => chatAvailable() && !place().settings
  const sessionListAvailable = () => workspaceAvailable() && place().mode === WORK_MODE
  // 改首页的当前会话（置顶、归档、标为未读）：只在正看着它时可用，免得改了看不见的会话；
  const homeSessionAvailable = () => chatAvailable() && isHomeShown(place())
  // 作用于主列会话（右栏面板、文件、审阅、侧边对话）：托管会话的页面（已安排页等）也可用，对象是那个页面的会话。
  const mainSessionAvailable = () => workspaceAvailable() && place().page.kind !== 'capabilities'
  /** ⌘W：关当前标签，没有看得见的标签时关窗口。对话框开着、完整视图里看着主列时都不动作。 */
  function closeTab() {
    if (!active() || application.store.getState().phase !== 'ready' || openDialogs.count() > 0) return
    if (workspaceAvailable()) {
      const view = panels.view()
      if (view.tabs && view.active) { panels.close([view.active]); return }
      if (view.full) return
    }
    void closeWindow().catch(error => logger.warn('[react:shell] window close failed', error))
  }
  if (active()) {
    lifetime.add(application.foundation.keybindings.registerAction('toggleSettings', () => {
      if (place().settings) closeSettings()
      else openSettings()
    }, undefined, shellAvailable))
    lifetime.add(application.foundation.keybindings.registerAction('toggleSidebar', () => layout.toggle(), undefined, () => shellAvailable() && layout.store.getState().available))
    lifetime.add(application.foundation.keybindings.registerAction('openFileTab', () => { panels.openFile() }, undefined, () => mainSessionAvailable() && panels.store.getState().localAvailable))
    lifetime.add(application.foundation.keybindings.registerAction('openReview', () => { panels.openReview() }, undefined, () => mainSessionAvailable() && panels.store.getState().localAvailable))
    lifetime.add(application.foundation.keybindings.registerAction('toggleChangeSidebar', panels.toggleSide, undefined, () => mainSessionAvailable() && panels.store.getState().available))
    lifetime.add(application.foundation.keybindings.registerAction('toggleFullView', panels.toggleFullView, undefined, () => mainSessionAvailable() && panels.store.getState().available))
    const terminalFeature = 'terminal'
    lifetime.add(application.foundation.keybindings.registerAction('focusTerminal', () => {
      panels.focusOrOpenFeature(terminalFeature)
    }, undefined, () => {
      const { available, localAvailable } = panels.store.getState()
      if (!mainSessionAvailable() || !available || !localAvailable) return false
      const entry = features.registry.store.getState().registrations.find(({ feature }) => feature.id === terminalFeature)
      return !!entry?.feature.sidePanelTab?.create.available()
    }))
    lifetime.add(application.foundation.keybindings.registerAction('goBack', history.back, undefined, () => shellAvailable() && history.store.getState().canGoBack))
    lifetime.add(application.foundation.keybindings.registerAction('goForward', history.forward, undefined, () => shellAvailable() && history.store.getState().canGoForward))
    lifetime.add(application.foundation.keybindings.registerAction('openSearch', openSearch, undefined, () => chatAvailable() && (place().mode === WORK_MODE || !!currentMode()?.openSearch)))
    lifetime.add(application.foundation.keybindings.registerAction('openFolder', () => { void sidebar.chooseFolder() }, undefined, () => chatAvailable() && sidebar.available))
    lifetime.add(application.foundation.keybindings.registerAction('newChat', newChat, undefined, workspaceAvailable))
    lifetime.add(application.foundation.keybindings.registerAction('openSideChat', () => {
      const id = panels.mainSessionId()
      // 对话页先收起功能视图；托管会话的视图（已安排页等）留在原地，侧边对话开在它的会话上。
      if (id) { if (!panels.hosting()) openHome(); void application.sideChats.open(id) }
    }, undefined, () => mainSessionAvailable() && (place().mode === WORK_MODE || panels.hosting()) && application.sideChats.parentAvailable(panels.mainSessionId() ?? '')))
    lifetime.add(application.foundation.keybindings.registerAction('previousSession', () => sidebar.openRelative(-1), undefined, sessionListAvailable))
    lifetime.add(application.foundation.keybindings.registerAction('nextSession', () => sidebar.openRelative(1), undefined, sessionListAvailable))
    lifetime.add(application.foundation.keybindings.registerAction('nextAttentionSession', sidebar.openNextAttention, undefined, sessionListAvailable))
    for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 9] as const)
      lifetime.add(application.foundation.keybindings.registerAction(`openSession${n}`, () => sidebar.openNth(n), undefined, sessionListAvailable))
    lifetime.add(application.foundation.keybindings.registerAction('togglePinSession', sidebar.togglePinCurrent, undefined, homeSessionAvailable))
    lifetime.add(application.foundation.keybindings.registerAction('archiveSession', sidebar.archiveCurrent, undefined, homeSessionAvailable))
    lifetime.add(application.foundation.keybindings.registerAction('markSessionUnread', sidebar.markCurrentUnread, undefined, homeSessionAvailable))
    lifetime.add(application.foundation.attachChatMenu({
      newChat() { if (chatAvailable()) newChat() }, closeTab,
    }))
    lifetime.add(application.store.subscribe(state => {
      if (state.phase === 'failed') lifetime.dispose()
      else if (state.phase === 'disposed') dispose()
    }))
  }
  /**
   * 蓝卡提示：新功能引导优先，其次不推荐模型提示，共用一个槽位（stores/react/shell-tips.ts）。只在用户能看见、也没在处理别的事时出：
   * 已进入主界面（不在登录、引导页）、窗口在前台、没有开着的对话框。
   */
  function createTips(options: NonNullable<ShellServices['tips']>) {
    const { persistence } = options, t = application.foundation.messages.t
    const warn = (message: string, error: unknown) => logger.warn(`[react:shell] ${message}`, error)
    const subscribeAll = (subscribes: ((listener: () => void) => () => void)[]) => (listener: () => void) => {
      const unsubscribes = subscribes.map(subscribe => subscribe(listener))
      return () => { for (const unsubscribe of unsubscribes) unsubscribe() }
    }
    const featureTips = createFeatureTips(options.features, { persistence, version: options.version, run: tip => tip.action.run(shell), warn })
    const deprecatedModel = createDeprecatedModelTip({
      workspace: application.workspace, persistence, warn,
      // 主对话在对话页的主列上露着：设置、能力中心、已安排与功能视图都盖住它，右栏铺满时也看不到它。
      visible: () => isHomeShown(place()) && application.isSessionVisible(application.workspace.store.getState().currentSessionId ?? ''),
      subscribeVisible: subscribeAll([navigation.store.subscribe, panels.store.subscribe]),
      // 与输入框里选模型失败的说法一致：远程设备没连上时说设备无响应。
      failed(session) {
        const device = session.device, offline = device !== undefined && application.remoteDevices?.store.getState().devices.find(item => item.serverId === device)?.status.kind !== 'ready'
        application.foundation.notices.showNotice('error', offline ? t('chat.composer.deviceNotResponding', { device: application.remoteDevices?.nameOf(device) || t('sidebar.remoteDevices.unnamed') }) : t('chat.composer.modelChangeFailed'))
      },
    })
    const scheduler = createShellTips([featureTips.source, deprecatedModel.source], {
      idle: () => chatAvailable() && windowChrome.store.getState().focused && openDialogs.count() === 0,
      subscribeIdle: subscribeAll([application.store.subscribe, windowChrome.store.subscribe, openDialogs.subscribe, ...(application.accountFlow ? [application.accountFlow.store.subscribe] : [])]),
    })
    lifetime.add(() => { scheduler.dispose(); featureTips.dispose(); deprecatedModel.dispose() })
    void featureTips.start()
    void deprecatedModel.start()
    return scheduler
  }
  showScheduledNotice()
  // 有切换器时才有切换模式的快捷键；macOS 上切换器占着侧栏顶部一截，侧栏随之不能太窄。
  let modeKeys: (() => void)[] = []
  function syncModes() {
    const count = features.modeIds().length, keybindings = application.foundation.keybindings
    layout.setMinWidth(navigationSidebarMinWidthFor(isMac ? count : 1))
    if ((count > 1) === (modeKeys.length > 0) || !active()) return
    if (count > 1) modeKeys = [
      keybindings.registerAction('previousMode', () => navigation.stepMode(-1), undefined, chatAvailable),
      keybindings.registerAction('nextMode', () => navigation.stepMode(1), undefined, chatAvailable),
    ]
    else for (const remove of modeKeys.splice(0)) remove()
  }
  syncModes()
  lifetime.add(features.registry.store.subscribe(syncModes))
  lifetime.add(features.store.subscribe(syncModes))
  lifetime.add(() => { for (const remove of modeKeys.splice(0)) remove() })
  const shell = {
    ...navigation, newChat, openSearch, features, layout, windowChrome, sidebar, panels, chatSummary, railPins, tips, closeTab, dispose,
  }
  return shell
}
export type ReactShell = ReturnType<typeof createShell>

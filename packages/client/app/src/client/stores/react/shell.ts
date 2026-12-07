import { createChatSummary, type ChatSummaryGit } from './chat-summary'
import { coreSettingsAvailable } from './settings-pages'
import { createStore } from 'zustand/vanilla'
import { createLifetime } from '@/lib/lifetime'
import { logger } from '@/lib/logger'
import type { ReactApplication } from './application'
import type { CapabilityLocation, CapabilityTab } from './capabilities'
import type { TrackingFeatureKey, TrackingService } from '@/services/tracking.service'
import type { FeatureHost } from './feature-host'
import { createNavigationHistory, type ShellLocation } from './navigation-history'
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
import { APP_PAGE_GUTTER, resolveWindowResizeLayout, type WindowResizeMemory } from '@/lib/app-layout'
import type { PersistenceService } from '@/types/persistence'
import type { PanelPreferencesService } from '@/services/panel-preferences.service'

export interface ShellServices {
  window?: WindowChromePort; git?: ChatSummaryGit; layoutPreferences?: LayoutPreferencesService; panelPreferences?: PanelPreferencesService; sidebar?: SidebarServices
  /** 蓝卡提示要用的：新功能引导的清单（界面层给出）、偏好与当前版本；不给时新功能引导与不推荐模型提示都不出。 */
  tips?: { features: readonly FeatureTip[]; persistence: Pick<PersistenceService, 'get' | 'set'>; version: string }
  /** 进入功能区的埋点；不给时不上报。 */
  tracking?: Pick<TrackingService, 'trackFeatureEnter' | 'trackFeatureViewEnter'>
}

/** 能力中心各 Tab 的 feature_key：技能沿用与 Web 端同名的 `skill_hub`。 */
const CAPABILITY_AREAS: Record<CapabilityTab, TrackingFeatureKey> = { plugins: 'plugins', packs: 'packs', skills: 'skill_hub', mcp: 'mcp' }

/** 窗口、布局与导航由应用实例持有；组件和 StrictMode 只订阅，不重复登记原生菜单/快捷键。 */
export function createShell(application: ReactApplication, features: FeatureHost, closeWindow: () => Promise<void> = async () => {}, services: ShellServices = {}) {
  const store = createStore(() => ({ coreView: 'chat' as 'chat' | 'capabilities' | 'automations', settingsOpen: false, settingsId: 'general', settingsDetail: null as string | null, settingsRevision: 0 }))
  const lifetime = createLifetime(error => logger.error('[react:shell] cleanup failed', error))
  const windowChrome = createWindowChrome(services.window)
  const layout = createShellLayout(services.layoutPreferences)
  lifetime.add(() => windowChrome.dispose())
  lifetime.add(() => layout.dispose())
  const sidebar = createSidebar(application, features, services.layoutPreferences, services.sidebar)
  lifetime.add(() => sidebar.dispose())
  const panels = createPanels(application, features, services.panelPreferences)
  const chatSummary = createChatSummary(services.layoutPreferences, services.git)
  // 图标栏上固定的功能页：用户从「更多」里固定，偏好只记本机。
  const railPins = createRailPins(services.layoutPreferences)
  lifetime.add(() => railPins.dispose())
  const tips = services.tips ? createTips(services.tips) : undefined
  lifetime.add(() => panels.dispose())
  // 窗口越过阈值时收放左右栏（照 Codex）：只看越线的那一次测量；不越线时不动，宽度不够就压窄对话区。
  // 工作区宽度按窗口去掉页面留白算，与左栏开合无关（Codex 是页面主体加上左栏当前的宽度）。
  let resizeMemory: WindowResizeMemory = { workspaceWidth: null, shellNarrow: false }
  lifetime.add(layout.store.subscribe((next, previous) => {
    if (next.rootWidth === previous.rootWidth || next.rootWidth <= 0) return
    const state = panels.store.getState(), scope = panels.current()
    const active = scope.side.find(tab => tab.id === scope.sideActive)
    const decision = resolveWindowResizeLayout(resizeMemory, {
      shellWidth: next.rootWidth,
      workspaceWidth: next.rootWidth - APP_PAGE_GUTTER,
      leftAvailable: next.available,
      leftOpen: next.open,
      leftAuto: layout.autoManaged(),
      rightAvailable: state.available,
      // Codex 里承载对话的标签在完整视图下不随窗口收起；我们对应的是侧聊。
      rightRetained: scope.open && state.fullView && active?.kind === 'sideChat',
    })
    resizeMemory = decision.memory
    if (decision.leftOpen !== undefined) layout.setAutoOpen(decision.leftOpen)
    // 收起时记成自动收起，之后越线变宽才恢复；用户手动开合右栏会清掉这个记号（见 panels）。
    if (decision.rightPanel === 'collapse' && scope.open) panels.setAutoCollapsed(false, true)
    else if (decision.rightPanel === 'restore' && state.autoCollapsed) panels.setAutoCollapsed(true, false)
  }))
  lifetime.add(application.attachMainSession(() => panels.mainSessionId()))
  lifetime.add(panels.store.subscribe((next, previous) => { if (next.mainSessionId !== previous.mainSessionId) application.mainSessionChanged() }))
  lifetime.add(application.attachPanelVisibility(id => {
    if (store.getState().settingsOpen || store.getState().coreView === 'capabilities' || (features.store.getState().view && !panels.hosting())) return false
    const state = panels.store.getState(), scope = panels.current()
    if (id === panels.mainSessionId()) return !scope.open || !state.fullView || state.mainViewActive
    const tab = [...scope.side, ...scope.bottom].find(tab => tab.kind === 'sideChat' && application.sideChats.store.getState().tabs.get(tab.id)?.sessionId === id)
    return !!tab && ((scope.open && scope.sideActive === tab.id && !(state.fullView && state.mainViewActive)) || (scope.bottomOpen && scope.bottomActive === tab.id))
  }))
  lifetime.add(store.subscribe(state => { panels.setCoreView(state.coreView); panels.setVisible(!state.settingsOpen && state.coreView !== 'capabilities') }))
  lifetime.add(application.browserRuntime.attachShortcuts((action, tabId) => {
    const found = panels.find(tabId), state = panels.store.getState(), scope = panels.current()
    if (!found || !state.available || found.key !== state.scopeKey || (found.surface === 'side' ? !scope.open || state.fullView && state.mainViewActive : !scope.bottomOpen)) return
    panels.focusSurface(found.surface)
    if (action === 'new-tab') panels.openBrowser(found.surface, tabId)
    else if (action === 'reopen-closed-tab') panels.reopen()
    else if (action === 'previous-tab' || action === 'next-tab') panels.adjacent(action === 'previous-tab' ? -1 : 1, found.surface)
    else if (action === 'close-other-tabs') panels.close(scope[found.surface].filter(tab => tab.id !== tabId).map(tab => tab.id))
    else if (action === 'reload') application.browserRuntime.reload(tabId)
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
  if (application.automations) lifetime.add(application.automations.store.subscribe((next, previous) => {
    if (next.revealRevision !== previous.revealRevision && next.revealSource) { openAutomations(); application.automations?.open(next.revealSource) }
    if (next.pageRevision !== previous.pageRevision) openAutomations()
  }))
  lifetime.add(application.sessionOperations.store.subscribe((next, previous) => {
    if (next.revealArchivedRevision !== previous.revealArchivedRevision) openSettings('archivedProjects')
  }))
  const active = () => !lifetime.disposed && !['failed', 'disposed'].includes(application.store.getState().phase)
  const coreSettings = (id: string) => coreSettingsAvailable(application, id)
  function openSettings(id?: string) {
    if (!active()) return
    // 不指定页面时进账户（侧栏第一项）；没有账户页的应用实例退回常规。正在看的页面消失时仍回常规，不算「打开」。
    if (id === undefined || coreSettings(id)) { features.closeSettings(); store.setState({ settingsId: id ?? (coreSettings('account') ? 'account' : 'general') }) }
    else if (!features.openSettings(id)) return
    store.setState(state => ({ settingsOpen: true, settingsDetail: null, settingsRevision: state.settingsRevision + 1 }))
  }
  if (application.importSettings) lifetime.add(application.importSettings.store.subscribe(() => {
    if (store.getState().settingsId === 'import' && !application.importSettings!.available()) store.setState({ settingsId: 'general', settingsDetail: null })
  }))
  function closeSettings() { if (active()) store.setState({ settingsOpen: false, settingsDetail: null }) }
  const chatAvailable = () => active() && application.store.getState().phase === 'ready'
  const keyboardChatAvailable = () => chatAvailable() && !store.getState().settingsOpen && store.getState().coreView === 'chat'
  // 作用于主列会话的快捷键（右栏面板、文件、审阅、侧边对话）在托管会话的视图（已安排页等）也可用，对象是那个视图的会话；
  // 首页侧栏列表的快捷键（新对话、上下切换、置顶归档等）仍只在对话页可用。
  const keyboardMainAvailable = () => chatAvailable() && !store.getState().settingsOpen && (store.getState().coreView === 'chat' || panels.hosting())
  function openHome() { if (active()) { store.setState({ coreView: 'chat' }); features.closeView(); closeSettings() } }
  function openCapabilities(location?: CapabilityLocation) { if (active() && application.capabilities) { features.closeView(); closeSettings(); store.setState({ coreView: 'capabilities' }); if (location) application.capabilities.navigate(location) } }
  function openAutomations() { if (active() && application.automations) { features.closeView(); closeSettings(); store.setState({ coreView: 'automations' }) } }
  function closeTab() {
    if (!chatAvailable()) return
    if (!store.getState().settingsOpen && panels.store.getState().available) {
      const state = panels.store.getState(), scope = panels.current()
      const focused = state.focusedSurface === 'bottom' && scope.bottomOpen ? 'bottom' : scope.open && !(state.fullView && state.mainViewActive) ? 'side' : scope.bottomOpen ? 'bottom' : null
      const id = focused === 'side' ? scope.sideActive : focused === 'bottom' ? scope.bottomActive : null
      if (id) { panels.close([id]); return }
    }
    void closeWindow().catch(error => logger.warn('[react:shell] window close failed', error))
  }
  const viewHistory = (id: string) => features.registry.store.getState().registrations.find(registration => registration.feature.id === id)?.feature.view?.history
  const currentLocation = (): ShellLocation | null => {
    if (store.getState().settingsOpen) return { kind: 'settings', id: features.store.getState().settings ?? store.getState().settingsId, ...(store.getState().settingsDetail ? { detail: store.getState().settingsDetail! } : {}) }
    if (store.getState().coreView === 'capabilities' && application.capabilities) return { kind: 'capability', location: application.capabilities.store.getState().location }
    if (store.getState().coreView === 'automations' && application.automations) return { kind: 'automations' }
    const view = features.store.getState().view
    if (view) {
      const id = view.slice('feature:'.length), state = viewHistory(id)?.current()
      return state === undefined ? { kind: 'feature', id } : { kind: 'feature', id, state }
    }
    const sessionId = application.workspace.store.getState().currentSessionId
    return sessionId ? { kind: 'chat', sessionId, ...(application.workspace.store.getState().previewArchivedId === sessionId ? { readOnlyArchived: true } : {}) } : null
  }
  const history = createNavigationHistory({
    current: currentLocation,
    valid(location) {
      if (location.kind === 'automations') return !!application.automations
      if (location.kind === 'capability') return !!application.capabilities && application.capabilities.valid(location.location)
      if (location.kind === 'chat') {
        // 首个有效目录前不拿占位空列表判定目标已删除。
        if (!application.workspace.store.getState().ready) return true
        const session = application.workspace.getSession(location.sessionId)
        return !!session && (!session.archived || location.readOnlyArchived === true) && !session.ephemeralKind
      }
      if (location.kind === 'settings' && coreSettings(location.id)) return true
      const open = features.registry.store.getState().registrations.some(registration => registration.feature.id === (location.kind === 'feature' ? location.id : location.id.slice('feature:'.length)) && (location.kind === 'feature' ? registration.feature.view && features.canOpen(registration) : features.canOpenSettings(registration)))
      // 视图内部的位置由功能判断还在不在（如标签已关掉），失效时前进、后退跳过这条。
      if (!open || location.kind !== 'feature' || location.state === undefined) return open
      return viewHistory(location.id)?.isRestorable(location.state) ?? true
    },
    apply(location) {
      if (location.kind === 'automations') openAutomations()
      else if (location.kind === 'capability') openCapabilities(location.location)
      else if (location.kind === 'settings') { openSettings(coreSettings(location.id) ? location.id : location.id.slice('feature:'.length)); if (location.detail) store.setState({ settingsDetail: location.detail }) }
      else if (location.kind === 'feature') {
        // 先打开视图（onOpen 可能复位二级状态），再切到记下的内部位置。
        if (features.openView(location.id)) {
          store.setState({ coreView: 'chat' }); closeSettings()
          if (location.state !== undefined) viewHistory(location.id)?.restore(location.state)
        }
      }
      else application.chatNavigation.openSession(location.sessionId, { readOnlyArchived: location.readOnlyArchived === true })
    },
  })
  lifetime.add(() => history.dispose())
  if (application.capabilities) lifetime.add(application.capabilities.store.subscribe(() => history.changed()))
  lifetime.add(store.subscribe(() => history.changed()))
  lifetime.add(features.store.subscribe((state, previous) => {
    if (state.view && store.getState().coreView !== 'chat') store.setState({ coreView: 'chat' })
    // 撤权或卸载时同步回到常规，连同旧详情一起清掉；重新获权不能自动复活旧页面。
    if (previous.settings && !state.settings) store.setState({ settingsId: 'general', settingsDetail: null })
    history.changed()
  }))
  lifetime.add(application.workspace.store.subscribe(() => history.changed()))
  // 功能视图内部位置变化时插件调用 invalidate，注册表的 revision 随之变化，这里重读 current() 记历史。
  lifetime.add(features.registry.store.subscribe(() => history.changed()))
  // feature.enter：按主列显示的功能区报，导航、后退前进与深链接同一口径。一次导航会先关功能视图、再切核心视图，
  // 合并到微任务里再比较，中间态不报；只在功能区变化时报，启动时所在的对话页不计（同 0.12）。设置页盖在主列上，不算离开。
  const tracking = services.tracking
  if (tracking) {
    const area = (): { feature: string } | { core: TrackingFeatureKey } => {
      const view = features.store.getState().view
      if (view) return { feature: view.slice('feature:'.length) }
      const core = store.getState().coreView
      if (core === 'capabilities' && application.capabilities) return { core: CAPABILITY_AREAS[application.capabilities.store.getState().location.tab] }
      return { core: core === 'automations' ? 'automations' : 'ai_chat' }
    }
    let entered = JSON.stringify(area()), queued = false
    const areaChanged = () => {
      if (queued) return
      queued = true
      queueMicrotask(() => {
        queued = false
        const next = area(), key = JSON.stringify(next)
        if (lifetime.disposed || key === entered) return
        entered = key
        if ('feature' in next) tracking.trackFeatureViewEnter(next.feature)
        else tracking.trackFeatureEnter(next.core)
      })
    }
    lifetime.add(store.subscribe(areaChanged))
    lifetime.add(features.store.subscribe(areaChanged))
    if (application.capabilities) lifetime.add(application.capabilities.store.subscribe(areaChanged))
  }
  function dispose() { lifetime.dispose(); store.setState({ settingsOpen: false, settingsDetail: null }) }
  if (active()) {
    lifetime.add(application.foundation.keybindings.registerAction('toggleSettings', () => {
      if (store.getState().settingsOpen) closeSettings()
      else openSettings()
    }, undefined, active))
    lifetime.add(application.foundation.keybindings.registerAction('toggleSidebar', () => layout.toggle(), undefined, () => active() && layout.store.getState().available))
    lifetime.add(application.foundation.keybindings.registerAction('openFileTab', () => { panels.openFile() }, undefined, () => keyboardMainAvailable() && panels.store.getState().bottomAvailable))
    lifetime.add(application.foundation.keybindings.registerAction('openReview', () => { panels.openReview() }, undefined, () => keyboardMainAvailable() && panels.store.getState().bottomAvailable))
    lifetime.add(application.foundation.keybindings.registerAction('toggleChangeSidebar', panels.toggleSide, undefined, () => keyboardMainAvailable() && panels.store.getState().available))
    lifetime.add(application.foundation.keybindings.registerAction('toggleFullView', panels.toggleFullView, undefined, () => keyboardMainAvailable() && panels.store.getState().available))
    lifetime.add(application.foundation.keybindings.registerAction('toggleBottomDock', panels.toggleBottom, undefined, () => keyboardMainAvailable() && panels.store.getState().bottomAvailable))
    lifetime.add(application.foundation.keybindings.registerAction('goBack', history.back, undefined, () => active() && history.store.getState().canGoBack))
    lifetime.add(application.foundation.keybindings.registerAction('goForward', history.forward, undefined, () => active() && history.store.getState().canGoForward))
    lifetime.add(application.foundation.keybindings.registerAction('openSearch', sidebar.openSearch, undefined, chatAvailable))
    lifetime.add(application.foundation.keybindings.registerAction('openFolder', () => { void sidebar.chooseFolder() }, undefined, () => chatAvailable() && sidebar.available))
    lifetime.add(application.foundation.keybindings.registerAction('newChat', () => { sidebar.newChat() }, undefined, keyboardChatAvailable))
    lifetime.add(application.foundation.keybindings.registerAction('openSideChat', () => {
      const id = panels.mainSessionId()
      // 对话页先收起功能视图；托管会话的视图（已安排页等）留在原地，侧边对话开在它的会话上。
      if (id) { if (store.getState().coreView === 'chat' && !panels.hosting()) openHome(); void application.sideChats.open(id) }
    }, undefined, () => keyboardMainAvailable() && application.sideChats.parentAvailable(panels.mainSessionId() ?? '')))
    // 侧栏会话的快捷键：切换、定位与当前会话的置顶、归档、标为未读，都只在对话页可用（同新对话）
    lifetime.add(application.foundation.keybindings.registerAction('previousSession', () => sidebar.openRelative(-1), undefined, keyboardChatAvailable))
    lifetime.add(application.foundation.keybindings.registerAction('nextSession', () => sidebar.openRelative(1), undefined, keyboardChatAvailable))
    lifetime.add(application.foundation.keybindings.registerAction('nextAttentionSession', sidebar.openNextAttention, undefined, keyboardChatAvailable))
    for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 9] as const)
      lifetime.add(application.foundation.keybindings.registerAction(`openSession${n}`, () => sidebar.openNth(n), undefined, keyboardChatAvailable))
    lifetime.add(application.foundation.keybindings.registerAction('togglePinSession', sidebar.togglePinCurrent, undefined, keyboardChatAvailable))
    lifetime.add(application.foundation.keybindings.registerAction('archiveSession', sidebar.archiveCurrent, undefined, keyboardChatAvailable))
    lifetime.add(application.foundation.keybindings.registerAction('markSessionUnread', sidebar.markCurrentUnread, undefined, keyboardChatAvailable))
    lifetime.add(application.foundation.attachChatMenu({
      newChat() { if (chatAvailable()) sidebar.newChat() }, closeTab,
    }))
    lifetime.add(application.chatNavigation.store.subscribe((next, before) => { if (next.revealRevision !== before.revealRevision) openHome() }))
    lifetime.add(application.store.subscribe(state => { if (state.phase === 'failed' || state.phase === 'disposed') dispose() }))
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
      visible: () => store.getState().coreView === 'chat' && !store.getState().settingsOpen && !features.store.getState().view && application.isSessionVisible(application.workspace.store.getState().currentSessionId ?? ''),
      subscribeVisible: subscribeAll([store.subscribe, features.store.subscribe, panels.store.subscribe]),
      // 与输入框里选模型失败的说法一致：远程设备没连上时说设备无响应。
      failed(session) {
        const device = session.device, offline = device !== undefined && application.remoteDevices?.store.getState().devices.find(item => item.serverId === device)?.status.kind !== 'ready'
        application.foundation.notices.showNotice('error', offline ? t('chat.composer.deviceNotResponding', { device: application.remoteDevices?.nameOf(device) || t('sidebar.remoteDevices.unnamed') }) : t('chat.composer.modelChangeFailed'))
      },
    })
    const scheduler = createShellTips([featureTips.source, deprecatedModel.source], {
      idle: () => application.store.getState().phase === 'ready' && (!application.accountFlow || application.accountFlow.store.getState().view === 'app') && windowChrome.store.getState().focused && openDialogs.count() === 0,
      subscribeIdle: subscribeAll([application.store.subscribe, windowChrome.store.subscribe, openDialogs.subscribe, ...(application.accountFlow ? [application.accountFlow.store.subscribe] : [])]),
    })
    lifetime.add(() => { scheduler.dispose(); featureTips.dispose(); deprecatedModel.dispose() })
    void featureTips.start()
    void deprecatedModel.start()
    return scheduler
  }
  showScheduledNotice()
  const shell = {
    store, features, layout, windowChrome, sidebar, history, panels, chatSummary, railPins, tips, openSettings, closeSettings, closeTab,
    openHome, openCapabilities, openAutomations,
    setSettingsDetail(detail: string | null) { if (active() && store.getState().settingsOpen) store.setState({ settingsDetail: detail }) },
    openView(id: string) { if (active() && features.openView(id)) { store.setState({ coreView: 'chat' }); closeSettings() } },
    /**
     * 功能设置页（「功能与插件」里那一行的详情、直达的 `feature:<id>`）的页内返回：回这个插件的功能页或「功能与插件」列表。
     * 上一步就是其中之一时沿历史退回去，与窗口栏的后退同一步；否则去列表并替换掉当前这一条。两种走法都不把这一页留在
     * 后退路径上，页内返回与窗口栏的后退怎么交替点都只往回走，不会来回跳。
     * 不看设置底下盖着哪一页：历史退回设置页时只盖上设置，底下留着的可能是之后才去的功能页。
     */
    backFromFeatureSettings(featureIds: readonly string[]) {
      const previous = history.previous()
      const fromFeature = previous?.kind === 'feature' && featureIds.includes(previous.id)
      const fromList = previous?.kind === 'settings' && previous.id === 'features' && previous.detail === undefined
      if (fromFeature || fromList) history.back()
      else history.replace(() => openSettings('features'))
    },
    /**
     * 能力中心详情页与 MCP 编辑页的页内层级返回（方案 A：层级向上 + 历史防乒乓）：
     * 上一步正好就是目标父页（如从插件/能力包列表进入详情，或从能力包详情下钻到技能/MCP）时沿历史后退一步；
     * 跨区直达（如从「设置 · 存储空间」「功能与插件」详情或外部深链跳转）时以 replace 切到目标父页，
     * 不把详情页留在后退路径上，保证页内返回与窗口栏后退交替点击时不来回乒乓。
     */
    backFromCapabilityDetail(target: CapabilityLocation) {
      if (!active() || !application.capabilities) return
      const previous = history.previous()
      const matchesTarget =
        previous?.kind === 'capability' &&
        previous.location.tab === target.tab &&
        previous.location.id === target.id &&
        previous.location.pack === target.pack &&
        previous.location.editor === target.editor
      if (matchesTarget) history.back()
      else history.replace(() => openCapabilities(target))
    },
    dispose,
  }
  return shell
}
export type ReactShell = ReturnType<typeof createShell>

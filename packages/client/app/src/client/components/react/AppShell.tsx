import { SettingsBreadcrumbs } from './settings/SettingsBreadcrumbs'
import { ImportBanner } from './settings/ImportSettings'
import { FtshareMigrationBanner } from './FtshareMigrationBanner'
import { AccountMenu, AccountDialogs } from './settings/AccountMenu'
import { InternalUserMark } from './settings/AccountSettings'
import { useFeatureAvailability } from '@/composables/react/useFeatureAvailability'
import { IconClock, IconClockFilled } from '@tabler/icons-react'
import { CapabilityDeepLinks } from './capabilities/DeepLinks'
import { IconPuzzle, IconPuzzleFilled } from '@tabler/icons-react'
import { createElement, useEffect, useLayoutEffect, useRef, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useStore } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import { IconArrowLeft, IconHome, IconPinnedOff, IconSettings, IconSettingsFilled, createReactComponent } from '@tabler/icons-react'
import type { FeatureIcon } from '@ftai/plugin-sdk/features'
import { sidebarMenuButtonVariants } from '@/components/ui/sidebar/variants'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { featureKey } from '@/lib/feature-ids'
import type { ReactApplication } from '@/stores/react/application'
import type { FeatureHost } from '@/stores/react/feature-host'
import { coreSettingsAvailable, computerUseListed } from '@/stores/react/settings-pages'
import { hasUnavailableActiveTask } from '@/stores/react/automations'
import type { ReactShell } from '@/stores/react/shell'
import { FeatureSlot } from './FeatureSlot'
import { NoticeToast } from './NoticeToast'
import { FeatureTipLayer } from './feature-tips/FeatureTipLayer'
import { settingsDetailPages, settingsPages } from './settings/settings-pages'
import { IconButton } from '@ftai/design-system'
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/Tooltip'
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from './ui/ContextMenu'
import { APP_NAVIGATION_RAIL_WIDTH, APP_PAGE_GUTTER } from '@/lib/app-layout'
import { isMac } from '@/lib/platform-info'
import { useShellLayout } from '@/composables/react/useShellLayout'
import { Sidebar } from './sidebar/Sidebar'
import { SidebarDialogs } from './sidebar/SidebarDialogs'
import { SearchDialog } from './sidebar/SearchDialog'
import { GrantRequestPrompt } from './capabilities/PluginCapabilities'
import { ShellProvider } from '@/composables/react/useShell'
import { ChatWorkspace, useWorkspaceView, WorkspaceViewHost, type WorkspaceView } from './layout/workspace-view'
import { WindowPage, MainWindowTitlebar, WindowNavigation, WindowMenuBar, WindowControls, NewChatButton, windowTitlebarGeometry, NON_MACOS_MENU_HEIGHT } from './layout/WindowTitlebar'
import { SidebarResizer } from './layout/SidebarResizer'
import { RailMoreMenu, hasMoreViews, moreViews, pinnedViews } from './layout/RailMoreMenu'
import { McpAppLayer } from './chat/McpApps'
import { BrowserLayer } from './chat/Browser'
import { OrphanWorktrees } from './panels/Worktrees'
import { PanelWorkspace, SplitToolbar } from './panels/PanelWorkspace'

// 用 Tabler 3.46.0 的 IconHomeDoorFilled 几何：门洞直通底边，避免小尺寸门框发虚。
const IconHomeDoorFilled = createReactComponent('filled', 'home-door-filled', 'HomeDoorFilled', [['path', { d: 'M12.707 2.293l9 9c.63 .63 .184 1.707 -.707 1.707h-1v6a3 3 0 0 1 -3 3h-2v-7a2 2 0 0 0 -2 -2h-2a2 2 0 0 0 -2 2v7h-2a3 3 0 0 1 -3 -3v-6h-1c-.89 0 -1.337 -1.077 -.707 -1.707l9 -9a1 1 0 0 1 1.414 0z', key: 'svg-0' }]])

/**
 * 图标栏的一个入口。给了 `onUnpin` 的是用户从「更多」固定过来的功能页：右键给「从侧边栏移除」，
 * 左键仍是普通打开，悬停提示照常。ContextMenu 的触发器与 Tooltip 的触发器叠在同一个按钮上。
 */
function RailButton({ label, active, internal, badge, tipAnchor, onClick, onUnpin, children }: { label: string; active: boolean; internal?: boolean; badge?: string; tipAnchor?: string; onClick(): void; onUnpin?(): void; children: ReactNode }) {
  const { t } = useCoreMessages()
  const ariaLabel = badge ? `${label} (${badge})` : label
  const icon = <>{children}{badge && <span data-rail-badge="attention" aria-hidden="true" className="pointer-events-none absolute end-1.5 top-1.5 size-1.5 rounded-full bg-destructive" />}</>
  const button = <IconButton variant="ghost" size="lg" className="app-shell-rail-button icon-button-tertiary" label={ariaLabel} aria-current={active ? 'page' : undefined} data-feature-tip={tipAnchor} onClick={onClick} icon={icon} />
  const tooltip = <Tooltip><TooltipTrigger asChild>{onUnpin ? <ContextMenuTrigger asChild>{button}</ContextMenuTrigger> : button}</TooltipTrigger>
    <TooltipContent side="right" className="flex flex-col gap-0.5"><span className="flex items-center gap-1.5">{label}{internal && <InternalUserMark />}</span>{badge && <span className="text-xs text-destructive">{badge}</span>}</TooltipContent></Tooltip>
  if (!onUnpin) return tooltip
  return <ContextMenu>
    {tooltip}
    <ContextMenuContent className="min-w-40"><ContextMenuItem onSelect={onUnpin}><IconPinnedOff aria-hidden="true" />{t('sidebar.unpinFromRail')}</ContextMenuItem></ContextMenuContent>
  </ContextMenu>
}
/**
 * 一级入口：核心入口与功能入口一起按 order 升序排列（首页 10、插件 20、自动化 30，功能取 `view.rail.order`）。
 * tipAnchor 是新功能引导指向它时用的名字（`rail:<入口>`，功能入口是 `rail:feature:<功能 id>`），见 feature-tips/tips.ts。
 */
interface RailItem { key: string; tipAnchor: string; order: number; label: string; icon: FeatureIcon; activeIcon: FeatureIcon; active: boolean; internal?: boolean; badge?: string; open(): void; unpin?(): void }

export function RuntimeFailure() {
  const { t } = useCoreMessages()
  return <WindowPage data-ftai-renderer="react" data-runtime-phase="failed">
    <div className="flex min-h-0 flex-1 items-center justify-center p-6"><div role="alert" className="window-no-drag flex max-w-lg select-text flex-col gap-2 text-center"><p className="text-sm font-medium">{t('shell.startupFailed')}</p><p className="text-xs text-muted-foreground">{t('shell.startupFailedDescription')}</p></div></div>
  </WindowPage>
}

// 切离首页时主对话区保留在 DOM 中但跳过样式/排版/绘制，切回时免去冷重建与滚动复位。
const HIDDEN_CHAT_STYLE: CSSProperties = { contentVisibility: 'hidden' }
const EMPTY_AUTOMATION_TASKS: readonly never[] = []

/** 外壳只消费统一视图描述；业务运行与持久资源继续归应用实例。 */
export function AppShell({ application, features, shell }: { application: ReactApplication; features: FeatureHost; shell: ReactShell }) {
  const phase = useStore(application.store, state => state.phase), messages = useCoreMessages(), { t } = messages
  useSyncExternalStore(application.importSettings?.store.subscribe ?? (() => () => {}), application.importSettings?.available ?? (() => false))
  // 电脑操控的侧栏入口按插件管理列表决定在不在（停用也在）；列表在启动后异步读到，订阅它才能在读到后把这一条画出来。
  useSyncExternalStore(application.pluginManagement?.store.subscribe ?? (() => () => {}), () => computerUseListed(application))
  const authMain = useSyncExternalStore(application.accountFlow?.store.subscribe ?? (() => () => {}), () => !application.accountFlow || application.accountFlow.store.getState().view === 'app')
  const skipLandingToken = useSyncExternalStore(application.accountFlow?.store.subscribe ?? (() => () => {}), () => application.accountFlow?.store.getState().skipLandingToken ?? 0)
  const handledSkipLanding = useRef(0)
  // 零自定义模型状态下跳过登录时，一次性引导至「设置 → 模型」以便立即配置 API Key。
  useEffect(() => {
    if (!authMain || skipLandingToken === 0 || skipLandingToken === handledSkipLanding.current) return
    handledSkipLanding.current = skipLandingToken
    shell.openSettings('models')
  }, [authMain, skipLandingToken, shell])
  const { coreView, settingsOpen, settingsId: coreSettingsId, settingsRevision } = useStore(shell.store, useShallow(state => ({
    coreView: state.coreView,
    settingsOpen: state.settingsOpen,
    settingsId: state.settingsId,
    settingsRevision: state.settingsRevision,
  })))
  const capabilitiesOpen = coreView === 'capabilities'
  const { view, settings } = useStore(features.store, useShallow(state => ({ view: state.view, settings: state.settings })))
  const registrations = useStore(features.registry.store, state => state.registrations)
  useStore(features.registry.store, state => state.revision)
  const workspaceView = useWorkspaceView(application, features, shell)
  const availability = useFeatureAvailability()
  // 顶层外壳只订阅布局开关；左栏宽度在拖拽、窗口缩放时逐帧变化，由下面的 layout effect 直接写到根节点，不重渲染整个外壳。
  const layout = useStore(shell.layout.store, useShallow(state => ({ open: state.open, peeking: state.peeking })))
  const chrome = useStore(shell.windowChrome.store, useShallow(state => ({
    focused: state.focused,
    fullscreen: state.fullscreen,
    geometry: state.geometry,
  })))
  const ContextPane = workspaceView.context === 'chat' ? null : workspaceView.context
  const hasContext = settingsOpen || workspaceView.context !== null
  const failed = phase === 'failed' || phase === 'disposed'
  const root = useShellLayout(shell, hasContext, !failed && authMain)
  useLayoutEffect(() => { if (!failed && authMain && root.current) features.start() }, [features, failed, authMain, root])
  const expanded = hasContext && layout.open
  useLayoutEffect(() => {
    const element = root.current
    if (!element) return
    const apply = () => {
      const width = `${shell.layout.width()}px`
      element.style.setProperty('--sidebar-width', width)
      element.style.setProperty('--app-shell-context-width', expanded ? width : '0px')
    }
    apply()
    return shell.layout.store.subscribe(apply)
  }, [shell, root, expanded, failed])
  const pending = useStore(application.workspace.store, state => state.currentSessionId ? state.sessions.get(state.currentSessionId)?.pending : undefined)
  // 切换账号后若有处于开启状态的定时任务绑定了不可用模型，在「已安排」图标上显示克制红点提示手动更换模型。
  const automationTasks = useSyncExternalStore(
    application.automations?.store.subscribe ?? (() => () => {}),
    () => application.automations?.store.getState().tasks ?? EMPTY_AUTOMATION_TASKS,
  )
  const automationsModelUnavailable = useStore(application.workspace.store, state =>
    hasUnavailableActiveTask(automationTasks, state.sessions, state.models.providers, state.ready),
  )
  const pinned = useStore(shell.railPins.store, state => state.pinned)
  // 非 macOS 的窗口控制覆盖所有页面：门户到 body，账号页隐藏外壳时也在右上角。
  const windowControls = !isMac && createPortal(<WindowControls shell={shell} />, document.body)
  // hook 都要在这次提前返回之前调用：运行失败时少调一个，React 会直接抛错、画不出失败页。
  if (failed) return <>{windowControls}<RuntimeFailure /></>
  const views = registrations.filter(registration => registration.feature.view?.rail && features.canOpen(registration)).sort((a, b) => a.feature.view!.rail!.order - b.feature.view!.rail!.order || a.feature.id.localeCompare(b.feature.id))
  const more = moreViews(features, pinned), moreActive = !settingsOpen && more.some(({ feature }) => view === featureKey(feature.id))
  const groups = settingsPages(features, messages, application), pages = [...groups.flatMap(group => group.items), ...settingsDetailPages(features)]
  const selectedId = settings ?? coreSettingsId
  const selectedPage = pages.find(page => page.id === selectedId) ?? pages.find(page => page.id === 'general')!
  // 二级页不占侧栏，高亮它的父页。
  const parentPage = pages.find(page => page.id === selectedPage.parent), activePageId = parentPage?.id ?? selectedPage.id
  // 收起上下文侧栏的首页补一个新对话入口；新对话页本身就是新建结果，不再重复提供。
  const showNewChat = !settingsOpen && workspaceView.context === 'chat' && !expanded && !pending
  const homeActive = !settingsOpen && !view && coreView === 'chat'
  const rail: RailItem[] = [
    // 首页已是当前入口时再点，重新展开被收起的会话侧栏；已安排页已是当前入口时再点，取消选中回到工作建议。
    { key: 'core:chat', tipAnchor: 'rail:home', order: 10, label: t('sidebar.home'), icon: IconHome, activeIcon: IconHomeDoorFilled, active: homeActive, open: () => { shell.openHome(); if (homeActive) shell.layout.setOpen(true) } },
    ...(application.capabilities ? [{ key: 'core:plugins', tipAnchor: 'rail:plugins', order: 20, label: t('sidebar.plugins'), icon: IconPuzzle, activeIcon: IconPuzzleFilled, active: !settingsOpen && capabilitiesOpen, open: () => shell.openCapabilities() }] : []),
    ...(application.automations ? [{ key: 'core:automations', tipAnchor: 'rail:automations', order: 30, label: t('sidebar.automations'), icon: IconClock, activeIcon: IconClockFilled, active: !settingsOpen && coreView === 'automations' && !view, badge: automationsModelUnavailable ? t('automations.railModelUnavailable') : undefined, open: () => { if (!settingsOpen && coreView === 'automations' && !view) application.automations!.showSuggestions(); shell.openAutomations() } }] : []),
    ...views.map(({ serial, feature, owner }) => {
      const entry = feature.view!.rail!
      return { key: `feature:${serial}`, tipAnchor: `rail:${featureKey(feature.id)}`, order: entry.order, label: entry.label(), icon: entry.icon, activeIcon: entry.activeIcon, active: !settingsOpen && view === featureKey(feature.id), internal: feature.view!.internal || availability.internalMark(owner), open: () => shell.openView(feature.id) }
    }),
  ].sort((a, b) => a.order - b.order)
  // 用户固定的功能页排在原有入口之后、「更多」之前，按固定的先后排列，不参与上面的 order 排序。
  rail.push(...pinnedViews(features, pinned).map(({ serial, feature, owner }) => {
    const entry = feature.view!.more!
    return { key: `pinned:${serial}`, tipAnchor: `rail:${featureKey(feature.id)}`, order: 0, label: entry.label(), icon: entry.icon, activeIcon: entry.activeIcon ?? entry.icon, active: !settingsOpen && view === featureKey(feature.id), internal: feature.view!.internal || availability.internalMark(owner), open: () => shell.openView(feature.id), unpin: () => shell.railPins.unpin(feature.id) }
  }))
  const geometry = windowTitlebarGeometry(shell)
  const controlCount = 2 + (hasContext ? 1 : 0) + (showNewChat ? 1 : 0)
  const style = {
    '--window-chrome-top': isMac ? '0px' : `${NON_MACOS_MENU_HEIGHT}px`,
    '--app-shell-titlebar-height': `${isMac ? geometry.height : NON_MACOS_MENU_HEIGHT}px`,
    '--app-shell-rail-width': `${APP_NAVIGATION_RAIL_WIDTH}px`, '--app-shell-page-gutter': `${APP_PAGE_GUTTER}px`,
    '--app-shell-window-control-center': `${geometry.center}px`,
    '--app-shell-window-navigation-end': `calc(${geometry.left}px + (var(--app-shell-window-control-size) + var(--app-shell-window-control-gap)) * ${controlCount})`,
  } as CSSProperties
  const toolbar = <WorkspaceToolbar view={workspaceView} settings={settingsOpen ? { label: selectedPage.label, parent: parentPage } : null} newChat={!isMac && showNewChat ? <NewChatButton application={application} placement="page" /> : null} />
  return <ShellProvider shell={shell}><WorkspaceViewHost features={features} active={!settingsOpen && authMain}><div ref={root} data-sidebar="window-shell" data-ftai-renderer="react" data-runtime-phase={phase} data-runtime-locale={messages.locale()} data-window-focused={chrome.focused} className="app-shell react-shell flex text-foreground" style={style}>
    {isMac ? <><MainWindowTitlebar shell={shell}><div className="app-shell-workspace-titlebar">{toolbar}</div></MainWindowTitlebar><WindowNavigation application={application} shell={shell} mac showNewChat={showNewChat} /></>
      : <WindowMenuBar application={application} shell={shell} features={features}><WindowNavigation application={application} shell={shell} mac={false} showNewChat={false} /></WindowMenuBar>}
    <div className="app-shell-body">
      <nav className="app-shell-navigation-rail" aria-label={t('sidebar.appNavigation')}>
        <div className="app-shell-rail-destinations">
          {rail.map(item => { const Icon = item.active ? item.activeIcon : item.icon; return <RailButton key={item.key} label={item.label} active={item.active} internal={item.internal} badge={item.badge} tipAnchor={item.tipAnchor} onClick={item.open} onUnpin={item.unpin}><Icon aria-hidden="true" /></RailButton> })}
          {hasMoreViews(features) && <RailMoreMenu items={more} active={moreActive} />}
        </div>
        {/* 设置齿轮与账号头像常驻；设置已打开时再点齿轮只展开分类，不把正在编辑的子页重置。 */}
        <div className="app-shell-rail-footer"><FeatureSlot host={features} kind="railFooter" />
          <RailButton label={t('sidebar.account.settings')} active={settingsOpen} onClick={() => settingsOpen ? shell.layout.setOpen(true) : shell.openSettings()}>{settingsOpen ? <IconSettingsFilled aria-hidden="true" /> : <IconSettings aria-hidden="true" />}</RailButton>
          {application.personalSettings && <AccountMenu/>}
        </div>
      </nav>
      <div className="app-shell-page-surface">
        <div className="react-shell-context" data-state={expanded ? 'expanded' : 'collapsed'} data-peeking={hasContext && layout.peeking} data-available={hasContext}>
          <div data-sidebar="shell" className="react-shell-context-content" {...(!expanded && !layout.peeking ? { inert: '', 'aria-hidden': true as const } : {})}>
            {/* 设置侧栏用 inset 结构：外壳顶部不留白，标题与返回行固定，只有分组区滚动。 */}
            {settingsOpen && <aside data-sidebar="sidebar" className="react-shell-settings flex h-full min-h-0 w-full flex-col px-1 pb-1 text-sidebar-foreground" aria-label={t('settings.title')}>
              <div className="text-selectable flex flex-col gap-0 px-1 pt-0 pb-1">
                <div className="app-shell-context-header"><span className="text-lg font-semibold leading-6">{t('settings.title')}</span></div>
                <div className="flex flex-col gap-1 pb-1"><button type="button" data-sidebar="menu-button" data-size="sm" className={`${sidebarMenuButtonVariants({ size: 'sm' })} px-2`} onClick={() => shell.closeSettings()}><IconArrowLeft aria-hidden="true" /><span>{t('settings.back')}</span></button></div>
              </div>
              <div className="text-selectable flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pt-1">
                {groups.map(group => <div key={group.id} className="relative flex w-full min-w-0 flex-col gap-1 px-1 py-0">
                  <div className="app-shell-context-section-title flex shrink-0 items-center rounded-md px-2 text-nav font-medium leading-5 text-text-tertiary/75">{group.label}</div>
                  <div className="flex w-full flex-col gap-1 text-nav leading-5">{group.items.map(page => {
                    const active = activePageId === page.id
                    // 核心一级页（含常驻侧栏的电脑操控 `feature:computer-use`）用完整 id；插件设置页去掉前缀交给注册表打开。
                    const target = coreSettingsAvailable(application, page.id) ? page.id : page.id.startsWith('feature:') ? page.id.slice('feature:'.length) : page.id
                    return <button key={page.id} type="button" data-sidebar="menu-button" data-size="sm" data-active={active} aria-current={active ? 'page' : undefined} className={`${sidebarMenuButtonVariants({ size: 'sm' })} px-2`} onClick={() => shell.openSettings(target)}><page.icon aria-hidden="true" /><span>{page.label}</span>{page.internal && <InternalUserMark />}</button>
                  })}</div>
                </div>)}
              </div>
            </aside>}
            {/* 会话侧栏常驻挂载：切到无侧栏一级视图时由外层 react-shell-context 隐藏并置 inert，
                打开设置或其他上下文侧栏时以 visibility: hidden 保活，避免 display: none 引发重排与溢出回弹（不用 content-visibility 的原因见 index.css）。 */}
            <div className="react-shell-sidebar-keepalive flex h-full min-h-0 w-full flex-col" hidden={settingsOpen || !!ContextPane} {...(settingsOpen || ContextPane ? { inert: '', 'aria-hidden': true as const } : {})}>
              <Sidebar application={application} shell={shell} />
            </div>
            {!settingsOpen && ContextPane && <ContextPane />}
          </div>
          <SidebarResizer layout={shell.layout} />
        </div>
        {/* 主区不建 container：container-type 自带 layout containment，会让 MCP 表面与面板拖拽柄这些 fixed 后代改以主区为包含块，视口坐标随之错位。 */}
        <main className="app-shell-main-surface app-shell-page-main min-w-0 flex-1 overflow-hidden" data-context-expanded={expanded}>
          {!isMac && toolbar}
          {settingsOpen && <div className="settings-content text-selectable flex min-h-0 flex-1 flex-col overflow-hidden overscroll-none" key={selectedPage.id + ":" + settingsRevision}>{selectedPage.content}</div>}
          {/* 设置只接管展示：工作区移出可视区而不是 display:none，布局与滚动位置保留，返回时不重排；隐藏内容同时退出键盘导航。 */}
          <div {...(settingsOpen ? { inert: '' } : {})} className={`react-shell-workspace flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden ${settingsOpen ? 'pointer-events-none absolute top-0 -left-[200vw] h-full w-full' : ''}`}>
            <ImportBanner/><FtshareMigrationBanner/><FeatureSlot host={features} kind="banner" />
            <PanelWorkspace view={workspaceView} hidden={settingsOpen}>{phase === 'starting' ? <p role="status" className="p-6 text-sm text-muted-foreground">{t('shell.starting')}</p> : <>
              {/* 主对话常驻挂载：切到定时任务、插件等一级视图时隐藏并跳过渲染，返回首页直接复用现有 DOM 与滚动状态。 */}
              <div
                className={workspaceView.key === 'chat' ? 'flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden' : 'pointer-events-none invisible absolute inset-0 flex min-h-0 min-w-0 flex-col overflow-hidden'}
                style={workspaceView.key === 'chat' ? undefined : HIDDEN_CHAT_STYLE}
                {...(workspaceView.key === 'chat' ? {} : { inert: '', 'aria-hidden': true as const })}
              >
                <ChatWorkspace active={workspaceView.key === 'chat'} />
              </div>
              {workspaceView.key !== 'chat' && createElement(workspaceView.component, { key: workspaceView.key })}
            </>}</PanelWorkspace>
          </div>
          <McpAppLayer visible={!settingsOpen && authMain} />
        </main>
      </div>
    </div>
    <BrowserLayer visible={!settingsOpen && authMain} />
    <FeatureSlot host={features} kind="overlay" />
    {application.personalSettings && <AccountDialogs/>}<CapabilityDeepLinks/><OrphanWorktrees/><SidebarDialogs app={application} shell={shell} /><SearchDialog app={application} shell={shell} /><GrantRequestPrompt/>
    <NoticeToast application={application} page={!authMain} />
    {shell.tips && <FeatureTipLayer tips={shell.tips} />}
    {windowControls}
  </div></WorkspaceViewHost></ShellProvider>
}

function WorkspaceToolbar({ view, settings, newChat }: { view: WorkspaceView; settings: { label: string; parent: { id: string; label: string } | undefined } | null; newChat: ReactNode }) {
  const toolbar = view.toolbar
  // 设置打开时顶栏只显示设置路径；新对话入口此时不显示。
  if (settings) return <div className="page-toolbar" data-size={isMac ? 'window' : 'page'} data-tabs={false} data-divided={isMac}>
    <div className="page-toolbar-content"><SettingsBreadcrumbs label={settings.label} parent={settings.parent}/></div>
  </div>
  // 纯展示标题保持拖窗（UI 规范「标题与标签的统一位置」），内部标记有悬浮说明，单独退出拖窗。
  return <SplitToolbar view={view}>{newChat}{toolbar && ('title' in toolbar ? <div className="page-toolbar-path"><span className="page-toolbar-title truncate">{toolbar.title}</span>{toolbar.internal && <span className="window-no-drag inline-flex shrink-0"><InternalUserMark /></span>}</div>
    : 'tabs' in toolbar ? <div className="page-toolbar-path">{createElement(toolbar.tabs)}</div> : createElement(toolbar.component))}</SplitToolbar>
}

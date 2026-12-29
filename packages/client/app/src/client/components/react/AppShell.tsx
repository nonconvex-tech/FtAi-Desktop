import { ActivityConsent } from './ActivityConsent'
import { SettingsBreadcrumbs } from './settings/SettingsBreadcrumbs'
import { ImportBanner } from './settings/ImportSettings'
import { SafeModeBanner } from './SafeModeBanner'
import { CredentialStoreNotice } from './CredentialStoreNotice'
import { FtshareMigrationBanner } from './FtshareMigrationBanner'
import { AccountMenu, AccountDialogs } from './settings/AccountMenu'
import { InternalUserMark } from './settings/AccountSettings'
import { useFeatureAvailability } from '@/composables/react/useFeatureAvailability'
import { IconClock, IconClockFilled } from '@tabler/icons-react'
import { CapabilityDeepLinks } from './capabilities/DeepLinks'
import { IconPuzzle, IconPuzzleFilled } from '@tabler/icons-react'
import { createElement, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useStore } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import { IconArrowLeft, IconPinnedOff, IconSettings, IconSettingsFilled } from '@tabler/icons-react'
import type { FeatureIcon, FeatureRailBadge } from '@ftai/plugin-sdk/features'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { featureKey } from '@/lib/feature-ids'
import type { ReactApplication } from '@/stores/react/application'
import type { FeatureHost, ModeRegistration } from '@/stores/react/feature-host'
import { coreSettingsAvailable, computerUseListed } from '@/stores/react/settings-pages'
import { hasUnavailableActiveTask } from '@/stores/react/automations'
import type { ReactShell } from '@/stores/react/shell'
import { FeatureSlot } from './FeatureSlot'
import { SlotErrorBoundary } from './SlotErrorBoundary'
import { NoticeToast } from './NoticeToast'
import { FeatureTipLayer } from './feature-tips/FeatureTipLayer'
import { settingsDetailPages, settingsPages } from './settings/settings-pages'
import { StatusDot } from './ui/StatusDot'
import { Toolbar, ToolbarContent, ToolbarPath } from './ui/Toolbar'
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/Tooltip'
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from './ui/ContextMenu'
import { isMac } from '@/lib/platform-info'
import { cn } from '@/lib/utils'
import { homeOf, inMode, isHomeShown, isShowing } from '@/lib/shell-place'
import { MODE_SWITCHER_INSET, modeSwitcherWidth } from '@/lib/app-layout'
import { useShellLayout } from '@/composables/react/useShellLayout'
import { Sidebar } from './sidebar/Sidebar'
import { SidebarDialogs } from './sidebar/SidebarDialogs'
import { SearchDialog } from './sidebar/SearchDialog'
import { GrantRequestPrompt } from './capabilities/PluginCapabilities'
import { ShellProvider } from '@/composables/react/useShell'
import { ChatWorkspace, HostedChatActions, modeViewKey, useWorkspaceView, WorkspaceViewHost, type WorkspaceView } from './layout/workspace-view'
import { WindowPage, MainWindowTitlebar, WindowNavigation, WindowMenuBar, WindowControls, NewChatButton, windowTitlebarGeometry, COMPACT_WINDOW_CONTROL_GAP, NON_MACOS_MENU_HEIGHT } from './layout/WindowTitlebar'
import { ModeSwitcher } from './layout/ModeSwitcher'
import { SidebarResizer } from './layout/SidebarResizer'
import { RailMoreMenu, hasMoreViews, moreViews, pinnedViews } from './layout/RailMoreMenu'
import { Button } from './ui/Button'
import { IconButton } from './ui/IconButton'
import { SidebarHeader } from './sidebar/SidebarHeader'
import { SidebarRow } from './sidebar/SidebarRow'
import { SidebarSectionTitle } from './sidebar/SidebarSectionTitle'
import { McpAppLayer } from './chat/McpApps'
import { BrowserLayer } from './chat/Browser'
import { OrphanWorktrees } from './panels/Worktrees'
import { PanelWorkspace } from './panels/PanelWorkspace'
import { SplitToolbar } from './panels/SplitToolbar'

/** 常驻挂载但不可见、不可交互的保活容器：布局与滚动位置保留，返回时不重排。 */
const KEEPALIVE_HIDDEN = 'pointer-events-none invisible absolute inset-0'
const NO_SUBSCRIBE = () => () => {}

/** 订阅可能不存在的子系统：缺失时不订阅，read 自己给出缺省值。 */
function useOptionalStore<T>(store: { subscribe(listener: () => void): () => void } | undefined, read: () => T): T {
  return useSyncExternalStore(store?.subscribe ?? NO_SUBSCRIBE, read)
}

/**
 * 统一侧栏顶部的一级导航行（与「新对话」同构竖排）。
 * 给了 `onUnpin` 的是用户从「更多」固定过来的功能页：右键给「从侧边栏移除」；
 * 有 `badge` 时在行尾显示克制圆点（未读等提醒是蓝点，要处理的问题是红点）并在悬停提示里说明原因。
 */
function SidebarNavRow({ label, active, internal, badge, tipAnchor, onClick, onUnpin, children }: { label: string; active: boolean; internal?: boolean; badge?: FeatureRailBadge | null; tipAnchor?: string; onClick(): void; onUnpin?(): void; children: ReactNode }) {
  const { t } = useCoreMessages()
  const ariaLabel = badge ? `${label} (${badge.label})` : undefined
  const tone = badge?.tone ?? 'info'
  const button = (
    <SidebarRow
      active={active}
      aria-label={ariaLabel}
      data-feature-tip={tipAnchor}
      onClick={onClick}
    >
      {children}
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {internal && <InternalUserMark />}
      {badge && <StatusDot tone={tone} />}
    </SidebarRow>
  )
  const trigger = onUnpin ? <ContextMenuTrigger asChild>{button}</ContextMenuTrigger> : button
  const wrapped = badge ? (
    <Tooltip>
      <TooltipTrigger asChild>{trigger}</TooltipTrigger>
      <TooltipContent side="right"><span className={cn('text-xs', tone === 'danger' && 'text-destructive')}>{badge.label}</span></TooltipContent>
    </Tooltip>
  ) : trigger
  if (!onUnpin) return wrapped
  return <ContextMenu>
    {wrapped}
    <ContextMenuContent className="min-w-40"><ContextMenuItem onSelect={onUnpin}><IconPinnedOff aria-hidden="true" />{t('sidebar.unpinFromRail')}</ContextMenuItem></ContextMenuContent>
  </ContextMenu>
}

/** 侧栏底部右侧带提示的纯图标动作（如设置齿轮）；与插件 `railFooter` 入口同用图标按钮的 32px 档。 */
function SidebarFooterAction({ label, active, onClick, children }: { label: string; active: boolean; onClick(): void; children: ReactNode }) {
  return <Tooltip>
    <TooltipTrigger asChild>
      <IconButton size="lg" aria-label={label} active={active} onClick={onClick}>
        {children}
      </IconButton>
    </TooltipTrigger>
    <TooltipContent side="top">{label}</TooltipContent>
  </Tooltip>
}

/**
 * 一级入口：插件 20、自动化 30，功能取 `view.rail.order`（「新对话」固定在最前，不参与 order 排序）。
 * tipAnchor 是新功能引导指向它时用的名字（`rail:<入口>`，功能入口是 `rail:feature:<功能 id>`），见 feature-tips/tips.ts。
 */
interface NavItem { key: string; tipAnchor: string; order: number; label: string; icon: FeatureIcon; activeIcon: FeatureIcon; active: boolean; internal?: boolean; badge?: FeatureRailBadge | null; open(): void; unpin?(): void }

/** 界面自己出错、画不下去时的整页。Windows 上没有系统菜单与系统标题栏，窗口按钮、更新与反馈都要在这里给；后者在主进程的那一页，不依赖出错的界面。 */
export function RuntimeFailure({ shell }: { shell: ReactShell }) {
  const { t } = useCoreMessages()
  const { lifeline } = useApplication()
  return <>
    {!isMac && <WindowControls shell={shell} />}
    <WindowPage data-ftai-renderer="react" data-runtime-phase="failed">
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-5 p-6">
        <div role="alert" className="flex max-w-lg select-text flex-col gap-2 text-center"><p className="text-sm font-medium">{t('shell.startupFailed')}</p><p className="text-xs text-muted-foreground">{t('shell.startupFailedDescription')}</p></div>
        {lifeline && <div className="flex flex-wrap justify-center gap-2">
          <Button onClick={lifeline.reloadPage}>{t('shell.reload')}</Button>
          <Button variant="outline" onClick={lifeline.checkForUpdates}>{t('onboarding.support')}</Button>
        </div>}
      </div>
    </WindowPage>
  </>
}

// 切离首页时主对话区保留在 DOM 中但跳过样式/排版/绘制，切回时免去冷重建与滚动复位。
const HIDDEN_CHAT_STYLE: CSSProperties = { contentVisibility: 'hidden' }
const EMPTY_AUTOMATION_TASKS: readonly never[] = []

/** 主列里常驻挂载的一页：不露出来时隐藏并跳过渲染，回来直接复用现有 DOM 与滚动状态。 */
function KeptPage({ active, children }: { active: boolean; children: ReactNode }) {
  return <div
    className={`flex min-h-0 min-w-0 flex-col overflow-hidden ${active ? 'flex-1' : KEEPALIVE_HIDDEN}`}
    style={active ? undefined : HIDDEN_CHAT_STYLE}
    {...(active ? {} : { inert: '', 'aria-hidden': true as const })}
  >{children}</div>
}

/** 这次运行里进过、现在还有的模式：第一次进去时才挂载，之后一直挂着。 */
function useKeptModes(features: FeatureHost, mode: string): readonly ModeRegistration[] {
  const [visited, setVisited] = useState<ReadonlySet<ModeRegistration>>(new Set())
  const modes = features.modes(), current = modes.find(({ feature }) => feature.mode.id === mode)
  const kept = modes.filter(registration => registration === current || visited.has(registration))
  if (current && !visited.has(current)) setVisited(new Set(kept))
  return kept
}

/** 外壳只消费统一视图描述；业务运行与持久资源继续归应用实例。 */
export function AppShell({ application, features, shell }: { application: ReactApplication; features: FeatureHost; shell: ReactShell }) {
  const phase = useStore(application.store, state => state.phase), messages = useCoreMessages(), { t } = messages
  useOptionalStore(application.importSettings?.store, () => application.importSettings?.available() ?? false)
  // 电脑操控的侧栏入口按插件管理列表决定在不在（停用也在）；列表在启动后异步读到，订阅它才能在读到后把这一条画出来。
  useOptionalStore(application.pluginManagement?.store, () => computerUseListed(application))
  const authMain = useOptionalStore(application.accountFlow?.store, () => !application.accountFlow || application.accountFlow.store.getState().view === 'app')
  const skipLandingToken = useOptionalStore(application.accountFlow?.store, () => application.accountFlow?.store.getState().skipLandingToken ?? 0)
  const handledSkipLanding = useRef(0)
  // 零自定义模型状态下跳过登录时，一次性引导至「设置 → 模型」以便立即配置 API Key。
  useEffect(() => {
    if (!authMain || skipLandingToken === 0 || skipLandingToken === handledSkipLanding.current) return
    handledSkipLanding.current = skipLandingToken
    shell.openSettings('models')
  }, [authMain, skipLandingToken, shell])
  const place = useStore(shell.store), settingsOpen = place.settings !== null
  const showing = (id: string) => isShowing(place, { kind: 'feature', id })
  const registrations = useStore(features.registry.store, state => state.registrations)
  // 注册表内容就地变化时 registrations 引用不变，订阅 revision 才能让导航与设置页重新计算。
  useStore(features.registry.store, state => state.revision)
  // 功能开关与身份变了，此刻有哪些模式也跟着变。
  useStore(features.store, state => state.revision)
  const keptModes = useKeptModes(features, place.mode), mode = features.modeOf(place.mode)?.feature.mode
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
  // 统一单侧栏：切到插件、自选、设备等顶层视图时侧栏常驻不消失，随时可收起/展开。
  const failed = phase === 'failed' || phase === 'disposed'
  const root = useShellLayout(shell, true, !failed && authMain)
  useLayoutEffect(() => { if (!failed && authMain && root.current) features.start() }, [features, failed, authMain, root])
  const expanded = layout.open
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
  // 切换账号后若有处于开启状态的定时任务绑定了不可用模型，在「已安排」入口上显示克制红点提示手动更换模型。
  const automationTasks = useOptionalStore(application.automations?.store, () => application.automations?.store.getState().tasks ?? EMPTY_AUTOMATION_TASKS)
  const automationsModelUnavailable = useStore(application.workspace.store, state =>
    hasUnavailableActiveTask(automationTasks, state.sessions, state.models.providers, state.ready),
  )
  const pinned = useStore(shell.railPins.store, state => state.pinned)
  // 非 macOS 的窗口控制覆盖所有页面：门户到 body，账号页隐藏外壳时也在右上角。
  const windowControls = !isMac && createPortal(<WindowControls shell={shell} />, document.body)
  // hook 都要在这次提前返回之前调用：运行失败时少调一个，React 会直接抛错、画不出失败页。
  if (failed) return <RuntimeFailure shell={shell} />
  const views = registrations.filter(registration => registration.feature.view?.rail && inMode(registration.feature.view.rail.modes, place.mode) && features.canOpen(registration)).sort((a, b) => a.feature.view!.rail!.order - b.feature.view!.rail!.order || a.feature.id.localeCompare(b.feature.id))
  const more = moreViews(features, pinned, place.mode), moreActive = more.some(({ feature }) => showing(feature.id))
  const groups = settingsPages(features, messages, application), pages = [...groups.flatMap(group => group.items), ...settingsDetailPages(features)]
  const selectedPage = pages.find(page => page.id === place.settings?.page) ?? pages.find(page => page.id === 'general')!
  // 二级页不占侧栏，高亮它的父页。
  const parentPage = pages.find(page => page.id === selectedPage.parent), activePageId = parentPage?.id ?? selectedPage.id
  // 收起侧栏时在顶栏左上补一个新对话入口；当前已在新对话空页时不再重复提供。
  const onNewChat = mode ? isShowing(place, homeOf(mode.id)) && !!mode.isNewChat?.() : isHomeShown(place) && !!pending
  const showNewChat = !settingsOpen && !expanded && !onNewChat
  const automationsActive = isShowing(place, { kind: 'automations' })
  const navItems: NavItem[] = [
    ...(application.capabilities ? [{ key: 'core:plugins', tipAnchor: 'rail:plugins', order: 20, label: t('sidebar.plugins'), icon: IconPuzzle, activeIcon: IconPuzzleFilled, active: isShowing(place, { kind: 'capabilities' }), open: () => shell.openCapabilities() }] : []),
    ...(application.automations ? [{ key: 'core:automations', tipAnchor: 'rail:automations', order: 30, label: t('sidebar.automations'), icon: IconClock, activeIcon: IconClockFilled, active: automationsActive, badge: automationsModelUnavailable ? { label: t('automations.railModelUnavailable'), tone: 'danger' as const } : null, open: () => { if (automationsActive) application.automations!.showSuggestions(); shell.openAutomations() } }] : []),
    ...views.map(({ serial, feature, owner }) => {
      const entry = feature.view!.rail!
      return { key: `feature:${serial}`, tipAnchor: `rail:${featureKey(feature.id)}`, order: entry.order, label: entry.label(), icon: entry.icon, activeIcon: entry.activeIcon, active: showing(feature.id), internal: feature.view!.internal || availability.internalMark(owner), badge: entry.badge?.() ?? null, open: () => shell.openView(feature.id) }
    }),
  ].sort((a, b) => a.order - b.order)
  // 用户固定的功能页排在原有入口之后、「更多」之前，按固定的先后排列，不参与上面的 order 排序。
  navItems.push(...pinnedViews(features, pinned, place.mode).map(({ serial, feature, owner }) => {
    const entry = feature.view!.more!
    return { key: `pinned:${serial}`, tipAnchor: `rail:${featureKey(feature.id)}`, order: 0, label: entry.label(), icon: entry.icon, activeIcon: entry.activeIcon ?? entry.icon, active: showing(feature.id), internal: feature.view!.internal || availability.internalMark(owner), open: () => shell.openView(feature.id), unpin: () => shell.railPins.unpin(feature.id) }
  }))
  const primaryNav = <>
    {navItems.map(item => {
      const Icon = item.active ? item.activeIcon : item.icon
      return <SidebarNavRow key={item.key} label={item.label} active={item.active} internal={item.internal} badge={item.badge} tipAnchor={item.tipAnchor} onClick={item.open} onUnpin={item.unpin}><Icon aria-hidden="true" /></SidebarNavRow>
    })}
    {hasMoreViews(features, place.mode) && <RailMoreMenu items={more} active={moreActive} />}
  </>
  const sidebarFooter = (
    <>
      <FeatureSlot host={features} kind="sidebarNotice" />
      <div className="app-shell-sidebar-footer flex shrink-0 items-center gap-1 px-1 pt-1">
        {application.personalSettings ? <AccountMenu /> : <div className="flex-1" />}
        <div className="app-shell-sidebar-footer-actions flex shrink-0 items-center gap-0.5">
          <FeatureSlot host={features} kind="railFooter" />
          <SidebarFooterAction label={t('sidebar.account.settings')} active={settingsOpen} onClick={() => settingsOpen ? shell.layout.setOpen(true) : shell.openSettings()}>
            {settingsOpen ? <IconSettingsFilled aria-hidden="true" /> : <IconSettings aria-hidden="true" />}
          </SidebarFooterAction>
        </div>
      </div>
    </>
  )
  const geometry = windowTitlebarGeometry(shell)
  const controlCount = 3 + (showNewChat ? 1 : 0), modeCount = features.modeIds().length
  // macOS 的模式切换器：侧栏展开时贴着侧栏右缘，收起时接在导航按钮后面、顶栏内容再往后让。
  const switcher = isMac && modeCount > 1, buttonsEnd = `${geometry.left}px + (var(--app-shell-window-control-size) + var(--app-shell-window-control-gap)) * ${controlCount}`
  const switcherWidth = modeSwitcherWidth(modeCount), afterButtons = `${buttonsEnd} + 4px`
  const style = {
    ...(switcher ? {
      '--app-shell-window-control-gap': `${COMPACT_WINDOW_CONTROL_GAP}px`,
      '--app-shell-mode-switcher-left': expanded ? `calc(var(--app-shell-context-width) - ${switcherWidth + MODE_SWITCHER_INSET}px)` : `calc(${afterButtons})`,
    } : {}),
    '--window-chrome-top': isMac ? '0px' : `${NON_MACOS_MENU_HEIGHT}px`,
    '--app-shell-titlebar-height': `${isMac ? geometry.height : NON_MACOS_MENU_HEIGHT}px`,
    '--app-shell-window-control-center': `${geometry.center}px`,
    '--app-shell-window-navigation-end': switcher && !expanded ? `calc(${afterButtons} + ${switcherWidth + 6}px)` : `calc(${buttonsEnd})`,
  } as CSSProperties
  const toolbar = <WorkspaceToolbar view={workspaceView} settings={settingsOpen ? { label: selectedPage.label, parent: parentPage } : null} newChat={!isMac && showNewChat ? <NewChatButton application={application} placement="page" /> : null} />
  // 只认主界面的真实点击和按键，不把启动、窗口激活、登录页或切换统计开关本身算作使用。
  function interact(event: { isTrusted: boolean }) {
    if (event.isTrusted) shell.stayInMode()
    if (event.isTrusted && phase === 'ready' && authMain && !settingsOpen) application.activity.interact()
  }
  return <ShellProvider shell={shell}><WorkspaceViewHost features={features} active={!settingsOpen && authMain}><div ref={root} onClickCapture={interact} onKeyDownCapture={interact} data-sidebar="window-shell" data-ftai-renderer="react" data-runtime-phase={phase} data-runtime-locale={messages.locale()} data-window-focused={chrome.focused} className="app-shell react-shell flex text-foreground" style={style}>
    {isMac ? <><MainWindowTitlebar shell={shell}><div className="app-shell-workspace-titlebar">{toolbar}</div></MainWindowTitlebar><WindowNavigation application={application} shell={shell} mac showNewChat={showNewChat} />{switcher && <ModeSwitcher application={application} shell={shell} mac />}</>
      : <WindowMenuBar application={application} shell={shell} features={features}><WindowNavigation application={application} shell={shell} mac={false} showNewChat={false} /></WindowMenuBar>}
    <div className="app-shell-body" data-sidebar-expanded={expanded}>
      <div className="react-shell-context" data-state={expanded ? 'expanded' : 'collapsed'} data-peeking={layout.peeking}>
        <div data-sidebar="shell" className="react-shell-context-content" {...(!expanded && !layout.peeking ? { inert: '', 'aria-hidden': true as const } : {})}>
          {/* 设置侧栏覆盖统一侧栏：标题与「返回应用」固定，只有分组区滚动。 */}
          {settingsOpen && <aside data-sidebar="sidebar" className="react-shell-settings flex h-full min-h-0 w-full flex-col px-1 pb-1 text-sidebar-foreground" aria-label={t('settings.title')}>
            <div className="text-selectable flex flex-col gap-0 px-1 pt-0 pb-1">
              <SidebarHeader><span className="text-lg font-semibold leading-6">{t('settings.title')}</span></SidebarHeader>
              <div className="flex flex-col gap-1 pb-1"><SidebarRow onClick={() => shell.closeSettings()}><IconArrowLeft aria-hidden="true" /><span>{t('settings.back')}</span></SidebarRow></div>
            </div>
            <div className="text-selectable flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pt-1">
              {groups.map(group => <div key={group.id} className="relative flex w-full min-w-0 flex-col gap-1 px-1 py-0">
                <SidebarSectionTitle className="shrink-0">{group.label}</SidebarSectionTitle>
                <div className="flex w-full flex-col gap-1 text-base leading-5">{group.items.map(page => {
                  const active = activePageId === page.id
                  // 核心一级页（含常驻侧栏的电脑操控 `feature:computer-use`）用完整 id；插件设置页去掉前缀交给注册表打开。
                  const target = coreSettingsAvailable(application, page.id) ? page.id : page.id.startsWith('feature:') ? page.id.slice('feature:'.length) : page.id
                  return <SidebarRow key={page.id} active={active} onClick={() => shell.openSettings(target)}><page.icon aria-hidden="true" /><span>{page.label}</span>{page.internal && <InternalUserMark />}</SidebarRow>
                })}</div>
              </div>)}
            </div>
          </aside>}
          {/* 统一导航侧栏常驻挂载：打开设置时以 visibility: hidden 保活，避免 display: none 引发重排与滚动回弹（不用 content-visibility 的原因见 index.css）。 */}
          <div className="react-shell-sidebar-keepalive flex h-full min-h-0 w-full flex-col" hidden={settingsOpen} {...(settingsOpen ? { inert: '', 'aria-hidden': true as const } : {})}>
            <Sidebar
              application={application}
              shell={shell}
              primaryNav={primaryNav}
              // 独占侧栏的列表渲染出错时，会话列表也是隐藏的，不能只留空白：按整页给出说明与重试。
              contextPane={!settingsOpen && ContextPane ? <ViewPart view={workspaceView} slot="viewContext" page={workspaceView.contextLayout === 'replace'}><ContextPane /></ViewPart> : null}
              contextLayout={workspaceView.contextLayout}
              modes={keptModes}
              footer={sidebarFooter}
            />
          </div>
        </div>
        <SidebarResizer layout={shell.layout} />
      </div>
      {/* 右侧主画布铺满窗口，不留边距、不做卡片（同时作为 .app-shell-page-surface 供内置浏览器计算裁剪）。
          不建 container：container-type 自带 layout containment，会让 MCP 表面与面板拖拽柄这些 fixed 后代改以主区为包含块，视口坐标随之错位。 */}
      <main className="app-shell-page-surface app-shell-main-surface app-shell-page-main min-w-0 flex-1 overflow-hidden" data-context-expanded={expanded}>
        {!isMac && toolbar}
        {settingsOpen && <div className="flex min-h-0 flex-1 flex-col overflow-hidden overscroll-none px-(--settings-content-padding-inline) pt-7 pb-8 text-selectable" key={selectedPage.id + ":" + place.settings?.revision}>{selectedPage.content}</div>}
        {/* 设置只接管展示：工作区保活隐藏而不是 display:none，隐藏内容同时退出键盘导航。 */}
        <div {...(settingsOpen ? { inert: '' } : {})} className={`react-shell-workspace flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden ${settingsOpen ? KEEPALIVE_HIDDEN : ''}`}>
          <SafeModeBanner/><CredentialStoreNotice place="banner"/><ImportBanner/><FtshareMigrationBanner/><FeatureSlot host={features} kind="banner" />
          <PanelWorkspace hidden={settingsOpen}>{phase === 'starting' ? <p role="status" className="p-6 text-sm text-muted-foreground">{t('shell.starting')}</p> : <>
            {/* 主对话常驻挂载：切到定时任务、插件等一级视图时隐藏并跳过渲染，返回首页直接复用现有 DOM 与滚动状态。 */}
            <KeptPage active={workspaceView.key === 'chat'}><ChatWorkspace active={workspaceView.key === 'chat'} /></KeptPage>
            {/* 功能声明的模式也一样，两边的草稿与滚动位置都在。 */}
            {keptModes.map(registration => <KeptPage key={registration.serial} active={workspaceView.key === modeViewKey(registration)}>
              <SlotErrorBoundary feature={registration.feature} slot="mode" page>{createElement(registration.feature.mode.view.component)}</SlotErrorBoundary>
            </KeptPage>)}
            {place.page.kind !== 'chat' && place.page.kind !== 'mode' && <ViewPart key={workspaceView.key} view={workspaceView} slot="view" page>{createElement(workspaceView.component)}</ViewPart>}
          </>}</PanelWorkspace>
        </div>
        <McpAppLayer visible={!settingsOpen && authMain} />
      </main>
    </div>
    <BrowserLayer visible={!settingsOpen && authMain} />
    <FeatureSlot host={features} kind="overlay" />
    {application.personalSettings && <AccountDialogs/>}<CapabilityDeepLinks/><OrphanWorktrees/><SidebarDialogs app={application} shell={shell} /><SearchDialog app={application} shell={shell} /><GrantRequestPrompt/>
    <NoticeToast application={application} page={!authMain} />
    {shell.tips && <FeatureTipLayer tips={shell.tips} />}
    {windowControls}
  </div>
    {/* Portal 也沿 React 树冒泡，选择统计的点击本身不能算主动使用。登录页和模型初始设置让位。 */}
    {phase === 'ready' && authMain && !settingsOpen && <ActivityConsent app={application} focused={chrome.focused} />}
  </WorkspaceViewHost></ShellProvider>
}

/** 视图里的一块：插件画的单独包一层，应用自己的照常交给整个应用的边界。 */
function ViewPart({ view, slot, page, children }: { view: WorkspaceView; slot: string; page?: boolean; children: ReactNode }) {
  return view.feature ? <SlotErrorBoundary feature={view.feature} slot={slot} page={page ?? false}>{children}</SlotErrorBoundary> : <>{children}</>
}

function WorkspaceToolbar({ view, settings, newChat }: { view: WorkspaceView; settings: { label: string; parent: { id: string; label: string } | undefined } | null; newChat: ReactNode }) {
  const toolbar = view.toolbar
  // 设置打开时顶栏只显示设置路径；新对话入口此时不显示。
  if (settings) return <Toolbar size={isMac ? 'window' : 'page'} divided={isMac}><ToolbarContent><SettingsBreadcrumbs label={settings.label} parent={settings.parent}/></ToolbarContent></Toolbar>
  // 纯展示标题保持拖窗（UI 规范「标题与标签的统一位置」），内部标记有悬浮说明，单独退出拖窗。
  return <SplitToolbar view={view}>{newChat}{toolbar && ('title' in toolbar ? <><ToolbarPath><span className="min-w-0 truncate font-medium text-foreground">{toolbar.title}</span>{toolbar.internal && <span className="window-no-drag inline-flex shrink-0"><InternalUserMark /></span>}</ToolbarPath><HostedChatActions hosted={view.sidePanel?.usage === 'session'} actions={toolbar.actions && <ViewPart key={view.key} view={view} slot="viewToolbar">{createElement(toolbar.actions)}</ViewPart>} /></>
    : 'tabs' in toolbar ? <ToolbarPath><ViewPart key={view.key} view={view} slot="viewToolbar">{createElement(toolbar.tabs)}</ViewPart></ToolbarPath> : createElement(toolbar.component))}</SplitToolbar>
}

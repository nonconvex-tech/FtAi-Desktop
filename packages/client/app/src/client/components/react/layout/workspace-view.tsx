import { createStore } from 'zustand/vanilla'
import { AutomationSidebar, AutomationsView } from '../automations/View'
import { AutomationDialogs } from '../automations/Editor'
import { IconClock } from '@tabler/icons-react'
import { CapabilityCenter, CapabilityToolbar } from '../capabilities/Center'
import { createContext, memo, useContext, useEffect, useLayoutEffect, useMemo, type ComponentType, type PropsWithChildren, type ReactNode } from 'react'
import { useStore } from 'zustand'
import { IconMessageCircle } from '@tabler/icons-react'
import type { FeatureDefinition, FeatureIcon } from '@ftai/plugin-sdk/features'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useDeviceName } from '@/composables/react/useRemoteDevice'
import { useFeatureAvailability } from '@/composables/react/useFeatureAvailability'
import type { ReactApplication } from '@/stores/react/application'
import type { FeatureHost, ModeRegistration } from '@/stores/react/feature-host'
import { FeatureSlot } from '../FeatureSlot'
import { FeatureOffView } from '../FeatureOffView'
import type { FeaturePlugin } from '@/services/plugin-manager.service'
import { Workspace } from '../chat/Workspace'
import { ChatSummaryToggle } from '../chat/ChatSummary'
import { ChatFeatures } from '../chat/context'
import { DeviceStatusDot, deviceHealthKey } from '../remote/DeviceStatus'
import { deviceHealth } from '@/lib/remote-device-status'
import { useRemoteDevicesState } from '@/composables/react/useSessionStates'
import { IconFolder, IconPictureInPicture } from '@tabler/icons-react'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'
import { IconButton } from '../ui/IconButton'
import { cn } from '@/lib/utils'
import { ToolbarActions, ToolbarPath } from '../ui/Toolbar'
import { WorktreeHandoff } from '../panels/Worktrees'
import { ProjectHoverCard } from '../sidebar/ProjectHoverCard'
import { useShell } from '@/composables/react/useShell'
import { useMainSessionId } from '@/composables/react/useMainSessionId'
import { isUnread } from '@/lib/sidebar-sessions'
import { HostedChatExtrasProvider, type HostedChatExtras } from '../chat/hosted-chat-extras'

export type WorkspaceToolbar = { title: string; internal?: boolean; actions?: ComponentType } | { tabs: ComponentType } | { component: ComponentType }
export interface WorkspaceView {
  key: string
  component: ComponentType
  /** 由插件画的视图：各块出错时只换掉那一块。 */
  feature?: FeatureDefinition
  /** 侧栏里的专属列表：'chat' 只有会话列表；给组件时按 `contextLayout` 与会话列表一起摆；null 没有专属列表。 */
  context: 'chat' | ComponentType | null
  /** 专属列表的摆法，同 SDK 的 `FeatureView.contextLayout`；缺省放在会话列表上方。 */
  contextLayout?: 'above' | 'replace' | undefined
  toolbar: WorkspaceToolbar | null
  sidePanel?: { usage: 'session' | 'tab' | 'browser'; suspended?: boolean; mainTab: { title: string; icon: FeatureIcon } }
}
const Host = createContext<{ features: FeatureHost; active: boolean } | null>(null)
function useHost() { const host = useContext(Host); if (!host) throw new Error('WorkspaceViewHost is required'); return host }
export function WorkspaceViewHost({ features, active, children }: PropsWithChildren<{ features: FeatureHost; active: boolean }>) {
  // 保持 Context 引用稳定，避免 AppShell 重渲染时无谓唤醒 ChatWorkspace / ChatToolbar。
  const value = useMemo(() => ({ features, active }), [features, active])
  return <Host.Provider value={value}><ChatFeatures host={features}>{children}</ChatFeatures></Host.Provider>
}
export const ChatWorkspace = memo(function ChatWorkspace({ active = true }: { active?: boolean }) {
  const application = useApplication(), { features, active: hostActive } = useHost()
  return <Workspace application={application} features={features} active={active && hostActive} />
})
/**
 * 托管会话的视图（已安排页、声明了 `view.session` 的功能页）主列里的对话：显示视图托管的会话，没有时不画。
 * 主列会话与面板、子 agent 等用的是同一个（panels 的 mainSessionId）；这里另传给 Workspace，只为不覆盖首页的当前会话。
 */
export function HostedChat({ sessionId, summary, header, replyFooter, footer, interruptedAction, status, timestamps }: HostedChatExtras & { sessionId?: string; summary?: boolean } = {}) {
  const application = useApplication(), { features, active } = useHost()
  const main = useMainSessionId(), id = sessionId ?? main
  // 与托管的会话同时显示的另一段：登记为看得见，停止、引用等才作用得到它
  const companion = !!id && id !== main
  useLayoutEffect(() => active && companion ? application.showCompanion(id) : undefined, [application, active, companion, id])
  // 看得见的会话就算读过，看着它跑完也一样；选中不走首页的 selectSession，这里补上。
  const readState = useStore(application.workspace.store, (state) => (id ? state.sessions.get(id)?.readState : undefined))
  useLayoutEffect(() => {
    if (active && id && isUnread(readState)) application.workspace.markRead(id)
  }, [application, active, id, readState])
  // 托管的会话不经首页的 selectSession 打开：历史在这里读（会话目录到了之后才有 session）
  const known = useStore(application.workspace.store, (state) => !!id && state.sessions.has(id))
  useEffect(() => {
    if (id && known) void application.chat.ensureHistory(id)
  }, [application, id, known])
  return id ? <HostedChatExtrasProvider value={{ sessionId: id, header, replyFooter, footer, interruptedAction, status, timestamps }}>
    <Workspace application={application} features={features} active={active} mainSessionId={id} companion={companion} summary={summary} />
  </HostedChatExtrasProvider> : null
}
/** 功能页与托管会话的页面的顶栏右侧：那条会话的画中画隐藏后，同首页一样从这里重新显示；再是页面自己的按钮。 */
export function HostedChatActions({ hosted = true, actions }: { hosted?: boolean; actions?: ReactNode }) {
  const id = useMainSessionId()
  return hosted || actions ? <ToolbarActions className="ms-auto">{hosted && id && <AgentViewIndicator sessionId={id} />}{actions}</ToolbarActions> : null
}
function ScheduledWorkspace() {
  // 弹窗随已安排页挂载：离开页面时卸载，草稿留在 store，回到页面后照原样恢复。
  return <><AutomationsView><HostedChat /></AutomationsView><AutomationDialogs /></>
}
/** 聊天顶栏左侧：功能前缀、项目图标与会话标题；右侧是工作树交接与侧聊。 */
function ChatToolbar() {
  const application = useApplication(), shell = useShell(), { features } = useHost(), { t } = useCoreMessages()
  const id = useStore(application.workspace.store, state => state.currentSessionId)
  const title = useStore(application.workspace.store, state => id ? state.sessions.get(id)?.title : undefined)
  const pending = useStore(application.workspace.store, state => id ? state.sessions.get(id)?.pending : undefined)
  const project = useStore(application.workspace.store, state => {
    const projectId = id ? state.sessions.get(id)?.projectId : null
    return projectId ? state.projects.find(item => item.id === projectId) ?? null : null
  })
  // 远程设备上的会话：标题前写出设备名，插件的标题栏、工作树交接与摘要都收起（lib/session-location.ts）
  const device = useStore(application.workspace.store, state => id ? state.sessions.get(id)?.device : undefined)
  const remoteDevice = useRemoteDevicesState(application, state => state.devices.find(item => item.serverId === device))
  const deviceName = useDeviceName(remoteDevice)
  const remote = device !== undefined
  const text = pending ? t('session.newChat') : title ?? t('changes.header.noChat')
  // 标题及其后空白保持拖窗（UI 规范「标题与标签的统一位置」）；插件插槽与项目图标是控件，只让它们实际占据的区域退出拖窗。
  return <><ToolbarPath
    // 没有项目图标时，标题与前方分割线再拉开一档留白（对齐 Codex 无项目会话的标题起点）。
    className={cn("flex-initial gap-0.5", !project && "group-data-[size=window]/toolbar:pl-2")}
  >
    {!remote && <span className="window-no-drag inline-flex min-w-0 items-center empty:hidden"><FeatureSlot host={features} kind="chatHeader" /></span>}
    {/* 设备名带连接状态点；点它在侧栏定位到这台设备（设备撤掉后只剩名字） */}
    {remote && (remoteDevice
      ? <Tooltip><TooltipTrigger asChild><IconButton wide className="window-no-drag max-w-40" onClick={() => { if (!shell.layout.store.getState().open) shell.layout.setOpen(true); shell.sidebar.revealDevice(device) }}>
          <DeviceStatusDot status={remoteDevice.status} />
          <span className="truncate">{deviceName}</span>
        </IconButton></TooltipTrigger><TooltipContent side="bottom">{`${deviceName} · ${t(deviceHealthKey(deviceHealth(remoteDevice.status)))}`}</TooltipContent></Tooltip>
      : <span className="max-w-40 shrink-0 truncate text-tertiary" title={deviceName}>{deviceName}</span>)}
    {/* 项目图标复用侧栏的项目悬浮卡片。 */}
    {project && <ProjectHoverCard app={application} shell={shell} project={project} side="bottom" align="start" sideOffset={6}><IconButton className="window-no-drag" aria-label={project.name}><IconFolder /></IconButton></ProjectHoverCard>}
    <span className="min-w-0 max-w-80 truncate font-medium text-foreground" title={text}>{text}</span>
  </ToolbarPath>{/* 顶栏动作只有运行位置菜单；侧边对话从右栏「＋」菜单与快捷键打开。 */}
  {id && !remote && <ToolbarActions className="ms-auto"><AgentViewIndicator sessionId={id} /><WorktreeHandoff key={id} sessionId={id}/>{!pending && <ChatSummaryToggle />}</ToolbarActions>}</>
}

/**
 * 「操控中」，两种时候出现：
 * - 这个对话有画中画卡片、而画中画被隐藏：点它重新显示（全局开关开着时一并关掉）；
 * - 画中画开着却看不见满 1 秒（卡片都没画面、四个角都放不下）：点它转到被控的窗口或标签，
 *   同点画中画最前那张。
 */
export function AgentViewIndicator({ sessionId }: { sessionId: string }) {
  const application = useApplication(), { t } = useCoreMessages()
  const hidden = useStore(application.agentView.store, state => state.indicators.has(sessionId))
  const unseen = useStore(application.agentView.store, state => state.unseen === sessionId)
  if (!hidden && !unseen) return null
  const label = hidden ? t('chat.agentView.indicator') : t('chat.agentView.indicatorFocus')
  const activate = () => { if (hidden) void application.agentView.showSession(sessionId); else application.agentView.focusFront() }
  return <Tooltip>
    <TooltipTrigger asChild><IconButton aria-label={label} onClick={activate}><IconPictureInPicture /></IconButton></TooltipTrigger>
    <TooltipContent side="bottom">{label}</TooltipContent>
  </Tooltip>
}

/** 没有插件管理时（测试、只读的组合）：没有关着的一方功能。 */
const NO_FEATURES = createStore<{ features: readonly FeaturePlugin[] }>(() => ({ features: [] }))

/** 模式主页面的视图键；它离开后仍挂着，外壳按这个键认出现在露着的是哪一个。 */
export const modeViewKey = ({ feature, serial }: ModeRegistration) => `mode:${feature.mode.id}:${serial}`

/** 所有主视图只有这一份描述；设置是独立覆盖层，不让外壳按业务视图添加分支。 */
export function useWorkspaceView(application: ReactApplication, features: FeatureHost, shell: import('@/stores/react/shell').ReactShell): WorkspaceView {
  const { t } = useCoreMessages()
  const availability = useFeatureAvailability()
  const page = useStore(shell.store, place => place.page)
  const registrations = useStore(features.registry.store, state => state.registrations)
  useStore(features.registry.store, state => state.revision)
  const id = useStore(application.workspace.store, state => state.currentSessionId)
  const title = useStore(application.workspace.store, state => id ? state.sessions.get(id)?.title : undefined)
  const hasMessages = useStore(application.workspace.messages.store, state => id ? (state.messages.get(id)?.length ?? 0) > 0 : false)
  const mode = page.kind === 'mode' ? features.modeOf(page.id) : undefined
  const registration = page.kind === 'feature' ? registrations.find(registration => registration.feature.id === page.id && registration.feature.view && features.canOpen(registration)) : undefined
  // 一方功能关着时插件常驻、入口还在，主列换成应用画的关闭页；列表还没读到时按开着
  const off = useStore(application.pluginManagement?.store ?? NO_FEATURES, state => !!registration && state.features.some(plugin => plugin.name === registration.owner && !plugin.enabled))
  if (page.kind === 'automations') return { key: 'automations', component: ScheduledWorkspace, context: AutomationSidebar, toolbar: { title: t('automations.title') }, sidePanel: { usage: 'session', mainTab: { title: t('sidebar.automations'), icon: IconClock } } }
  if (page.kind === 'capabilities') return { key: 'capabilities', component: CapabilityCenter, context: null, toolbar: { component: CapabilityToolbar } }
  if (mode) {
    const { feature, owner } = mode, { view, label, icon } = feature.mode
    const toolbar = typeof view.toolbar === 'function' ? view.toolbar() : view.toolbar, mainTab = { title: label(), icon }
    return {
      key: modeViewKey(mode), feature, component: view.component, context: null,
      toolbar: 'tabs' in toolbar ? { tabs: toolbar.tabs } : { title: toolbar.title(), internal: view.internal || availability.internalMark(owner), actions: toolbar.actions },
      sidePanel: view.session ? { usage: 'session', mainTab } : view.sidePanel ? { usage: view.sidePanel, suspended: !(view.sidePanelVisible?.() ?? true), mainTab } : undefined,
    }
  }
  if (registration?.feature.view) {
    const { feature, serial, owner } = registration, view = feature.view!
    const toolbar = typeof view.toolbar === 'function' ? view.toolbar() : view.toolbar
    const internal = view.internal || availability.internalMark(owner)
    if (off && !view.renderWhenOff) return { key: `feature:${feature.id}:${serial}:off`, component: FeatureOffView, context: null, toolbar: { title: 'tabs' in toolbar ? view.more?.label() ?? view.rail?.label() ?? '' : toolbar.title(), internal } }
    // 托管会话的视图（`view.session`）同已安排页：右栏按会话用，主列标签写视图的名字
    const sidePanel: WorkspaceView['sidePanel'] = !view.rail ? undefined
      : view.session ? { usage: 'session', mainTab: { title: view.rail.label(), icon: view.rail.icon } }
      : view.sidePanel ? { usage: view.sidePanel, suspended: !(view.sidePanelVisible?.() ?? true), mainTab: { title: view.rail.label(), icon: view.rail.icon } } : undefined
    return {
      key: `feature:${feature.id}:${serial}`, feature, component: view.component, context: view.context ?? null, contextLayout: view.contextLayout,
      toolbar: 'tabs' in toolbar ? { tabs: toolbar.tabs } : { title: toolbar.title(), internal, actions: toolbar.actions },
      sidePanel,
    }
  }
  return {
    key: 'chat', component: ChatWorkspace, context: 'chat',
    toolbar: !id || hasMessages ? { component: ChatToolbar } : null,
    sidePanel: { usage: 'session', mainTab: { title: title || t('workspaceLayout.chatTab'), icon: IconMessageCircle } },
  }
}

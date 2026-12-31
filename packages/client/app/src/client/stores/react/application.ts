import { onRemoteDevice, remoteSupportsAttachments } from '@/lib/session-location'
import { sessionRunning, sideChatsBySource } from '@/lib/sidebar-sessions'
import { getManagedModelExtension, subscribeManagedModelExtension } from '@/lib/managed-provider-registry'
import { subscribeSubscriptionProviders } from '@/lib/subscription-providers'
import { createAccountFlow, type AccountFlowServices } from './account-flow'
import { createActivity } from './activity'
import type { LifelineService } from '@/services/lifeline.service'
import type { ActivityService } from '@/services/account-host'
import { createAutomations, type AutomationServices } from './automations'
import { createPersonalSettings, type PersonalSettingsServices } from './personal-settings'
import { createPersonalization, type PersonalizationServices } from './personalization'
import { createModelsSettings, type ModelsSettingsServices } from './models-settings'
import { createNetworkSettings } from './network-settings'
import { createDataSourcesSettings, type DataSourcesSettingsServices, type DataSourcesSettingsTracking } from './data-sources-settings'
import { createLifeline } from './lifeline'
import { createFtshareMigration } from './ftshare-migration'
import { createWorktreeSettings } from './worktree-settings'
import { createStorageSettings, type StorageSettingsServices } from './storage-settings'
import { createImportSettings } from './import-settings'
import { createCapabilityLinks, type CapabilityLinkServices } from './capability-links'
import { createCapabilities, type CapabilityServices } from './capabilities'
import { createPluginManagement, type PluginManagementTracking } from './plugin-management'
import type { PluginManagerService } from '@/services/plugin-manager.service'
import { createCredentialAccess } from './credential-access'
import { createCredentialStore } from './credential-store'
import { createPluginTrust } from './plugin-trust'
import { createAgentPresets } from './agent-presets'
import type { CredentialAccessService } from '@/services/credential-access.service'
import type { CredentialStoreService } from '@/services/credential-store.service'
import type { PluginTrustService } from '@/services/plugin-trust.service'
import type { AgentPresetsService } from '@/services/agent-presets.service'
import { createFeatureAvailability, remotelyAvailable, remotelyUnavailable } from './feature-availability'
import type { FeatureAvailabilityService } from '@/services/feature-availability.service'
import type { GoalService } from '@/services/goal.service'
import type { SubAgentService } from '@/services/sub-agent.service'
import { createGoals } from './goals'
import { createSubAgents } from './sub-agents'
import { BROWSER_EXTENSION_PACKAGE, createBrowserSettings, type BrowserSettingsServices } from './browser-settings'
import { createStore } from 'zustand/vanilla'
import type { AccountSnapshot, AuthService } from '@/services/auth.service'
import type { ModelCatalogView, ProviderService } from '@/services/provider.service'
import type { ProjectCatalog, ProjectService } from '@/services/project.service'
import type { SessionCatalog, SessionService } from '@/services/session.service'
import type { ChatService } from '@/services/chat.service'
import type { CustomProvider } from '@/types/provider'
import type { TrackingService } from '@/services/tracking.service'
import { createLifetime } from '@/lib/lifetime'
import { logger } from '@/lib/logger'
import { createInteractions } from './interactions'
import { createBrowserTools } from './browser-tools'
import { createFoundation, type FoundationServices } from './foundation'
import { createWorkspace } from './workspace'
import { createChat, type ChatReadService } from './chat'
import { createContent, type ContentServices } from './content'
import { createComposer, type ComposerServices } from './composer'
import { createMcpApps, type McpAppServices } from './mcp-apps'
import { createBrowser, type BrowserServices } from './browser'
import { createAgentView } from './agent-view'
import { isScheduledTurn } from '@/lib/agent-view/agent-view-source'
import { createSending, type SendingServices } from './sending'
import { createSessionOperations, type SessionOperationServices } from './session-operations'
import { createSessionReplacements } from './session-replacements'
import { createThreadOps } from './thread-ops'
import { createQuoteSources } from './quote-sources'
import { createSideChats, type ReactSideChats } from './side-chats'
import { createWorktrees, type WorktreeServices } from './worktrees'
import { createWorkbench, type WorkbenchServices } from './workbench'
import { createChatNavigation } from './chat-navigation'
import { createSessionSearch } from './session-search'
import { createStockCards, type StockCardServices } from './stock-cards'
import { createHostCommands } from './host-commands'
import type { CommandService } from '@/services/command.service'
import { createAutoArchive, type AutoArchivePreferences } from './auto-archive'
import { createRemoteDevices, REMOTE_CONTROL_PACKAGE, type RemoteDevicesServices } from './remote-devices'
import { createServerSetup } from './server-setup'

export interface ApplicationServices {
  accountWindow?: AccountFlowServices['window']
  /** 运行时登录策略；未提供（非桌面/测试环境）时默认不允许跳过登录。 */
  authPolicy?: () => Promise<{ allowSkipLogin: boolean }>
  personalSettings?: PersonalSettingsServices
  personalization?: PersonalizationServices
  modelsSettings?: ModelsSettingsServices
  networkSettings?: Parameters<typeof createNetworkSettings>[0]
  dataSourcesSettings?: DataSourcesSettingsServices
  worktreeSettings?: Parameters<typeof createWorktreeSettings>[0]
  importSettings?: Parameters<typeof createImportSettings>[0]
  storageSettings?: StorageSettingsServices
  automations?: AutomationServices
  capabilityLinks?: CapabilityLinkServices
  capabilities?: CapabilityServices
  pluginManagement?: PluginManagerService
  credentialAccess?: CredentialAccessService
  credentialStore?: CredentialStoreService
  pluginTrust?: PluginTrustService
  agentPresets?: AgentPresetsService
  featureAvailability?: FeatureAvailabilityService
  hostCommands?: CommandService
  browserSettings?: BrowserSettingsServices
  workbench?: WorkbenchServices
  worktrees?: WorktreeServices
  activity?: ActivityService
  /** 埋点；没给时不上报。 */
  tracking?: Pick<TrackingService, 'trackChatSuccess' | 'trackWorktreeCreateSuccess' | 'trackWorktreeHandoffSuccess'> & PluginManagementTracking & DataSourcesSettingsTracking
  /** 远程设备（这台桌面端当控制端）；没给时侧栏没有远程设备。 */
  remoteDevices?: RemoteDevicesServices
  /** 在系统浏览器里打开「添加新的 Linux 服务器」的登录确认页；和 {@link remoteDevices} 都给了才有这个引导。 */
  openServerVerification?: (url: string) => Promise<unknown>
  /** 自动归档的天数存在哪；不给时没有自动归档。 */
  autoArchive?: AutoArchivePreferences
  goal: GoalService
  subAgent: SubAgentService
  foundation: FoundationServices
  lifeline?: LifelineService
  content: ContentServices
  composer: ComposerServices
  mcpApps: McpAppServices
  /** `chromeEnabled` 由应用按能力键的远程可用性给出（见 createApplication），入口不传。 */
  browserRuntime: Omit<BrowserServices, 'chromeEnabled'>
  sending: Pick<SendingServices, 'worktree'>
  sessionOperations: SessionOperationServices
  auth: Pick<AuthService, 'onAccountChanged'>
  provider: Pick<ProviderService, 'onCatalogChanged' | 'onDeviceCatalogs' | 'listCustomProviders'>
  project: Pick<ProjectService, 'onCatalogChanged'>
  session: Pick<SessionService, 'create' | 'onCatalogChanged' | 'search' | 'selectModel' | 'setPermissionMode' | 'setWebSearchEnabled' | 'setDataSourceSelections' | 'rename' | 'pin' | 'unpin' | 'archive' | 'unarchive' | 'delete' | 'markRead' | 'markUnread'>
  chat: Pick<ChatService, 'onInteractionRequest' | 'onInteractionResolved' | 'respondApproval' | 'answerQuestion' | 'streamMessage' | 'streamCompact' | 'submitFollowUp' | 'updateQueuedPrompt' | 'forkSession' | 'forkSideChat' | 'fileAttachmentPath'> & ChatReadService
  browser: Parameters<typeof createBrowserTools>[0]
  stockCards: StockCardServices
}

/**
 * 每次应用挂载创建一个实例，在组件树外同步接通交互与浏览器桥，再等待宿主首份数据。
 * ready 表示基础目录与本机状态已到齐；历史按会话另记就绪，执行器未接通时不跟随或续发轮次。
 */
export function createApplication(services: ApplicationServices) {
  const lifetime = createLifetime(error => logger.error('[react:application] cleanup failed', error))
  const store = createStore<{
    phase: 'starting' | 'ready' | 'failed' | 'disposed'
    error: unknown
  }>(() => ({ phase: 'starting', error: null }))
  const identity = createStore<{
    account: AccountSnapshot | null
    models: ModelCatalogView | null
    customProviders: readonly CustomProvider[]
    customProvidersError: unknown
  }>(() => ({ account: null, models: null, customProviders: [], customProvidersError: null }))
  const catalogs = createStore<{
    projects: ProjectCatalog
    sessions: SessionCatalog
  }>(() => ({ projects: { ready: false, projects: [] }, sessions: { ready: false, sessions: [], sideChats: [] } }))
  let panelTransfer: ((oldId: string, newId: string) => (completed: boolean) => void) | undefined
  const browserTools = createBrowserTools(services.browser)
  // 远程可用性提前建好：Chrome 扩展开不开放读它（下面的 chromeEnabled），连接随其余宿主订阅在 initialize 里接上
  const featureAvailability = services.featureAvailability ? createFeatureAvailability(services.featureAvailability) : undefined
  lifetime.add(() => featureAvailability?.dispose())
  // Chrome 扩展开不开放跟随能力键 `@ftai/browser-extension`（宿主登记的受管控能力，缺键按不开放）：每次读都是当前值，
  // 模型下一次调浏览器工具就跟上，不用重启（设置页经 useFeatureAvailability 读同一份）。没有远程开关的服务或快照还没到时按不开放
  const chromeAvailable = () => !!featureAvailability && remotelyAvailable(featureAvailability.store.getState().features, BROWSER_EXTENSION_PACKAGE)
  const browserSettings = services.browserSettings ? createBrowserSettings(services.browserSettings) : undefined
  lifetime.add(() => browserSettings?.dispose())
  /**
   * 托盘「运行中」的先后，按主对话记（见下面的 syncTrayRunning）：主对话在这个应用实例里从不在跑变成在跑时记一个递增序号，
   * 不在跑了就删掉，最近开始的排在前面。宿主不给一轮开始的时刻，所以按本机看到的先后排；
   * 应用启动时已经在跑的对话按运行通知或队列推送到达的先后排。
   */
  const runningSince = new Map<string, number>()
  let runningSerial = 0
  /** 没有标题的会话统一显示为「新对话」：托盘、审批通知、浏览器面板共用。 */
  const sessionTitle = (title: string | null | undefined) => title?.trim() || foundation.messages.t('session.newChat')
  /** 应用已启动完成且未销毁。 */
  const appReady = () => !lifetime.disposed && store.getState().phase === 'ready'
  /** 账号主体键：用户与当前公司任一变化都算换了主体。 */
  const accountKey = (account: AccountSnapshot | null | undefined) =>
    JSON.stringify([account?.user?.id ?? null, account?.user?.activeCompanyId ?? null])
  /** 侧聊（含正被接替的）是否归侧聊控制器所有。 */
  const ownsSideChat = (id: string): boolean => sideChats.owns(id)
    || [...replacements.store.getState().sessions].some(([oldId, job]) => job.newId === id && sideChats.owns(oldId))
  /** 托盘的一条会话：标题为空时用占位文案，项目按目录里的名字。 */
  const traySession = (session: SessionCatalog['sessions'][number], names: ReadonlyMap<string, string>) => ({
    id: session.id,
    title: sessionTitle(session.title),
    project: (session.projectId ? names.get(session.projectId) : undefined) ?? foundation.messages.t('tray.noProject'),
  })
  const projectNames = (projects: ProjectCatalog) => new Map(projects.projects.map(project => [project.id, project.name]))
  const foundation = createFoundation(services.foundation, {
    recent() {
      const { projects, sessions } = catalogs.getState()
      if (!projects.ready || !sessions.ready) return null
      const names = projectNames(projects)
      // 托盘只消费宿主元数据；不提前水合聊天历史，也不把后台目录排序写回原状态。
      return sessions.sessions.filter(session => !session.archived)
        .sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 100)
        .map(session => traySession(session, names))
    },
    running() {
      const { projects, sessions } = catalogs.getState()
      const names = projectNames(projects), byId = new Map(sessions.sessions.map(session => [session.id, session]))
      // 只列目录里的主对话：侧聊已算到主对话头上；标签关掉后还在跑的侧聊不在目录的主对话里，不列。归档的对话侧栏不显示，也不列。
      return [...runningSince].sort((a, b) => b[1] - a[1]).flatMap(([id]) => {
        const session = byId.get(id)
        if (!session || session.archived || workspace.getSession(id)?.ephemeralKind === 'sideChat') return []
        return [traySession(session, names)]
      })
    },
    title(sessionId) {
      const { sessions } = catalogs.getState()
      const session = sessions.sessions.find(each => each.id === sessionId) ?? sessions.sideChats.find(each => each.id === sessionId)
      return sessionTitle(session?.title)
    },
  })
  const workspace = createWorkspace(services.foundation.persistence, services.session, key => foundation.messages.t(key))
  // 主列正在显示的会话由外壳接上：首页就是当前会话，已安排页是右栏的会话（首页当前会话不变）。
  // 只跟一条会话的状态（子 agent 面板、Goal 订阅、画中画、浏览器与 MCP 面板的归属）都按它算；没接外壳时就是当前会话。
  let mainSessionProvider: (() => string | null) | undefined
  const mainSession = () => mainSessionProvider ? mainSessionProvider() : workspace.store.getState().currentSessionId
  const accountFlow = services.personalSettings ? createAccountFlow({ auth: services.personalSettings.auth, window: services.accountWindow, openExternal: services.personalSettings.openExternal }, () => identity.getState().account, () => identity.getState().customProviders.length > 0, () => foundation.preferences.store.getState().dark) : undefined
  lifetime.add(() => accountFlow?.dispose())
  const activity = createActivity(services.activity, () => !!identity.getState().account?.user)
  lifetime.add(activity.dispose)
  lifetime.add(identity.subscribe((next, previous) => { if (next.account !== previous.account) accountFlow?.changed() }))
  const personalSettings = services.personalSettings ? createPersonalSettings(services.personalSettings, () => identity.getState().account, foundation.notices, foundation.messages.t, accountFlow) : undefined
  lifetime.add(() => personalSettings?.dispose())
  if (personalSettings && services.foundation.menu.onLogOut) lifetime.add(services.foundation.menu.onLogOut(() => { void personalSettings.logout() }))
  const modelsSettings = services.modelsSettings ? createModelsSettings(services.modelsSettings, () => identity.getState().customProviders, customProviders => identity.setState({ customProviders, customProvidersError: null }), foundation.notices, foundation.messages.t) : undefined
  lifetime.add(() => modelsSettings?.dispose())
  const personalization = services.personalization ? createPersonalization(services.personalization, foundation.notices, foundation.messages.t) : undefined
  lifetime.add(() => personalization?.dispose())
  const networkSettings = services.networkSettings ? createNetworkSettings(services.networkSettings, foundation.notices, foundation.messages.t) : undefined
  lifetime.add(() => networkSettings?.dispose())
  const storageSettings = services.storageSettings ? createStorageSettings(services.storageSettings) : undefined
  lifetime.add(() => storageSettings?.dispose())
  const chat: ReturnType<typeof createChat> = createChat(workspace, services.chat, id => interactions.dismissSession(id), ownsSideChat,
    // 对话成功埋点：模型取这一轮最后用的那个，宿主没记下时退回会话选的模型
    (id, done) => {
      const models = done.turnUsage?.models ?? []
      services.tracking?.trackChatSuccess(models[models.length - 1]?.model ?? workspace.getSession(id)?.selectedModel ?? '', done)
    })
  const interactions = createInteractions(services.chat, {
    allowsSession: id => !workspace.isReleasedSideChat(id) && (workspace.getSession(id)?.ephemeralKind !== 'sideChat' || ownsSideChat(id)),
    routingReady: () => workspace.store.getState().ready && catalogs.getState().sessions.ready,
    permissionMode: id => workspace.effectivePermissionMode(id),
    attachQuestion: request => chat.attachQuestion(request),
    awaitsRun: id => chat.awaitsRun(id),
    resolveQuestion: (request, resolution) => chat.resolveQuestion(request, resolution),
    reopenQuestion: request => chat.reopenQuestion(request),
    notifyApproval: sessionId => foundation.notifications.notifyApprovalRequired({
      sessionId, sessionTitle: sessionTitle(workspace.getSession(sessionId)?.title),
    }),
  })
  // 等运行流的提问（interactions.routeQuestion）在会话接上新的流式消息时重新路由。
  lifetime.add(chat.store.subscribe((next, before) => {
    for (const [id, session] of next.sessions)
      if (session.streamingMessageId && session.streamingMessageId !== before.sessions.get(id)?.streamingMessageId) return interactions.routeQuestions()
  }))
  const workbench = services.workbench ? createWorkbench(services.workbench, workspace) : undefined
  lifetime.add(() => workbench?.dispose())
  const automations = services.automations ? createAutomations(services.automations, workspace, foundation.messages, foundation.notices, foundation.notifications,
    async (id, text) => composer.requestSubmit(id, { content: text }), id => chat.ensureHistory(id), id => threads.requestFocus(id),
    (sessionId, deliveryId) => chatNavigation.locate({ sessionId, deliveryId, terms: [] }), () => identity.getState().account?.user?.id ?? null) : undefined
  lifetime.add(() => automations?.dispose())
  if (automations) lifetime.add(automations.store.subscribe((next, previous) => {
    if (next.tasks === previous.tasks && next.creationSessionId === previous.creationSessionId) return
    const ids = new Set(next.tasks.map(task => task.sessionId))
    if (next.creationSessionId) ids.add(next.creationSessionId)
    workspace.store.setState({ scheduledSessionIds: ids })
  }))
  // 消息卡片沿用同一宿主目录的投影，不再单独发 catalog 请求或登记 schedule/changed。
  const content = createContent(automations ? { ...services.content, schedules: {
    catalog: async () => [...automations.store.getState().tasks],
    onChanged: handler => automations.store.subscribe((next, previous) => { if (next.tasks !== previous.tasks) handler() }),
  } } : services.content, { notice: foundation.notices.showNotice, t: foundation.messages.t, remote: id => onRemoteDevice(workspace.getSession(id)) })
  const composer = createComposer(
    workspace,
    services.composer,
    services.foundation.persistence,
    foundation.messages.t,
    (id, message) => sending.submit(id, message),
    session => {
      if (session?.device === undefined) return true
      const device = remoteDevices?.store.getState().devices.find(item => item.serverId === session.device)
      return remoteSupportsAttachments(device)
    },
  )
  const dataSourcesSettings = services.dataSourcesSettings ? createDataSourcesSettings(services.dataSourcesSettings, composer, personalSettings, () => identity.getState().account, services.tracking) : undefined
  lifetime.add(() => dataSourcesSettings?.dispose())
  const lifeline = services.lifeline ? createLifeline(services.lifeline) : undefined
  if (lifeline) lifetime.add(lifeline.takeUpdateChecks(
    () => store.getState().phase === 'ready' && (!accountFlow || accountFlow.store.getState().view === 'app'),
    accountFlow ? [store, accountFlow.store] : [store],
  ))
  const ftshareMigration = services.capabilities ? createFtshareMigration({
    persistence: services.foundation.persistence,
    data: services.composer.data,
    packs: services.capabilities.packs,
    skills: services.capabilities.skills,
    mcp: services.capabilities.mcp,
    ensureDefaultDataSelection: sourceId => workspace.ensureDefaultDataSelection(sourceId),
  }) : undefined
  lifetime.add(() => ftshareMigration?.dispose())
  const capabilities = services.capabilities ? createCapabilities(services.capabilities, composer, workspace, foundation.messages.t) : undefined
  const pluginManagement = services.pluginManagement ? createPluginManagement(services.pluginManagement, services.tracking) : undefined
  const credentialAccess = services.credentialAccess ? createCredentialAccess(services.credentialAccess, foundation.notices, foundation.messages.t) : undefined
  lifetime.add(() => credentialAccess?.dispose())
  const credentialStore = services.credentialStore ? createCredentialStore(services.credentialStore, foundation.notices, foundation.messages.t) : undefined
  lifetime.add(() => credentialStore?.dispose())
  const pluginTrust = services.pluginTrust ? createPluginTrust(services.pluginTrust, foundation.notices, foundation.messages.t) : undefined
  lifetime.add(() => pluginTrust?.dispose())
  const agentPresets = services.agentPresets ? createAgentPresets(services.agentPresets, foundation.notices, foundation.messages.t) : undefined
  lifetime.add(() => agentPresets?.dispose())
  const capabilityLinks = capabilities && services.capabilityLinks ? createCapabilityLinks(services.capabilityLinks, capabilities, () => identity.getState().account, foundation.notices, foundation.messages.t) : undefined
  lifetime.add(() => capabilityLinks?.dispose())
  lifetime.add(() => capabilities?.dispose())
  lifetime.add(() => pluginManagement?.dispose())
  const mcpApps = createMcpApps(services.mcpApps, {
    available: id => !lifetime.disposed && !!workspace.getSession(id) && !workspace.getSession(id)?.archived,
    // App 代发与输入框共用门禁，不读取用户草稿，不解除 Chrome 的人工取消。
    sendMessage: async (id, text) => composer.requestSubmit(id, { content: text }),
    openLink: url => content.requestLink(url),
    onFullscreen: id => { const source = sideChats.sourceOf(id) ?? id; for (const related of relatedSessionIds(source)) browserRuntime.showPanel(related, false); sideChats.activateResource(source, id); subAgents.close() },
  })
  const browserRuntime = createBrowser({ ...services.browserRuntime, get chromeEnabled() { return chromeAvailable() } }, {
    available: id => !lifetime.disposed && !!workspace.getSession(id) && !workspace.getSession(id)?.archived,
    retained: id => !!workspace.getSession(id),
    currentSession: () => browserPanelSession(),
    title: id => sessionTitle(workspace.getSession(id)?.title),
    t: foundation.messages.t,
    // 无人值守的一轮不弹画中画：本轮由定时任务发起（与电脑操控插件同一判据；子 agent 的会话不会成为当前对话）。
    unattended: (id, turnId) => isScheduledTurn(workspace.messages.get(id), turnId),
    // agent 要求显示浏览器时，用户是不是正停在这个对话（主列显示着它）；不是就等切回再展开。
    isCurrent: id => mainSession() === id,
  })
  // 画中画核心：只写一份，各路画面源登记进来：内置浏览器、Chrome（经扩展操作的标签，动作后换截图，不是连续画面）两路在这里，
  // 插件给的（如电脑操控）由功能注册登记。两路浏览器共用运行时的无人值守判据（见上面的 unattended）。
  const agentView = createAgentView(services.foundation.persistence)
  lifetime.add(() => agentView.dispose())
  lifetime.add(agentView.addSource(browserRuntime.viewSource))
  // Chrome 卡片不参与下面的压掉：右栏显示的是内置浏览器，与 Chrome 里的标签无关
  lifetime.add(agentView.addSource(browserRuntime.chromeViewSource))
  // 右栏显示着某个对话的内置浏览器时，压掉这个对话的全部内置浏览器卡片（落点同步之后由运行时通知）。
  // 电脑操控的卡片不在这一路里，照常显示。
  const syncSuppressed = () => agentView.setSuppressed(browserRuntime.viewSource, browserRuntime.viewSource.suppressedTabs())
  lifetime.add(browserRuntime.viewSource.onShownChange(syncSuppressed))
  syncSuppressed()
  // 当前对话只看主对话：侧聊里的 agent 操控浏览器时，主对话的画中画不显示它。
  agentView.setCurrentSession(mainSession())
  lifetime.add(workspace.store.subscribe((next, before) => {
    if (next.currentSessionId === before.currentSessionId) return
    agentView.setCurrentSession(mainSession())
    // agent 在用户不在时要求显示的标签：切回那个对话就展开。在这里而不是等右栏换作用域之后做：右栏整理作用域期间
    // 不响应展开请求，那时再展开会被吞掉；这时会话已经切过去，右栏收到浏览器的变化会先换到新会话的作用域再展开。
    // 「在不在」与「切回」用同一口径（主列会话）；主列换了而当前对话没变的情况（如从「已安排」页回到聊天）由 mainSessionChanged 接着
    const main = mainSession()
    if (main) browserRuntime.showPending(main)
  }))
  const goals = createGoals(workspace, services.goal, mainSession)
  const stockCards = createStockCards(workspace, services.stockCards)
  const subAgents = createSubAgents(workspace, services.subAgent, mainSession)
  const hostCommands = createHostCommands(services.hostCommands)
  lifetime.add(() => hostCommands.dispose())
  const remoteDevices = services.remoteDevices ? createRemoteDevices(services.remoteDevices) : undefined
  lifetime.add(() => remoteDevices?.dispose())
  const sending = createSending(workspace, chat, composer, { ...services.sending, chat: services.chat, goal: services.goal }, {
    // 远程会话所在的设备没连上时不能发送：草稿留着，发送按钮说明原因
    deviceReady: id => {
      const device = workspace.getSession(id)?.device
      return device === undefined || remoteDevices?.store.getState().devices.find(d => d.serverId === device)?.status.kind === 'ready'
    },
    ready: () => appReady() && browserTools.store.getState().executorReady && chat.store.getState().followingEnabled,
    clearCancelled: id => browserRuntime.clearCancelled(id), locale: foundation.messages.locale, t: foundation.messages.t,
    notice: foundation.notices.showNotice, visible: id => isSessionVisible(id), hostCommands,
    onWorktreeCreated: () => services.tracking?.trackWorktreeCreateSuccess('chat'),
    beginUserTurn: activity.beginUserTurn,
    modelsLoaded: () => identity.getState().models !== null,
    subscribe(listener) {
      const stops = [store.subscribe(listener), browserTools.store.subscribe(listener), identity.subscribe(listener), remoteDevices?.store.subscribe(listener)]
      return () => stops.forEach(stop => stop?.())
    },
  })
  // 在跑的对话：画中画据此记首次默认值、处理「隐藏全部在跑的对话」。侧聊不会成为当前对话，不算进来。
  let runningKey = ''
  const syncRunning = (
    next: ReturnType<typeof chat.store.getState>,
    before: ReturnType<typeof chat.store.getState>,
  ) => {
    if (next.sessions === before.sessions) return
    let runningChanged = false
    for (const [id, state] of next.sessions) {
      if (state.running !== (before.sessions.get(id)?.running ?? false)) { runningChanged = true; break }
    }
    if (!runningChanged) {
      for (const [id, state] of before.sessions) {
        if (state.running && !next.sessions.has(id)) { runningChanged = true; break }
      }
    }
    if (!runningChanged) return
    const ids: string[] = []
    for (const [id, state] of next.sessions) {
      if (state.running && workspace.getSession(id)?.ephemeralKind !== 'sideChat') ids.push(id)
    }
    ids.sort()
    const key = ids.join('\n')
    if (key === runningKey) return
    runningKey = key; agentView.setRunningSessions(ids)
  }
  lifetime.add(chat.store.subscribe(syncRunning))
  const sessionOccupancy = (id: string) => { const state = chat.store.getState().sessions.get(id); return { sending: sending.isOccupied(id), running: !!state?.running, queueRunning: !!state?.queue.running, stopping: !!state?.stopping } }
  const sessionBusy = (id: string) => Object.values(sessionOccupancy(id)).some(Boolean)
  const worktrees = services.worktrees ? createWorktrees(workspace, services.worktrees, {
    ready: appReady,
    busy: sessionBusy,
    t: foundation.messages.t,
    onWorktreeCreated: () => services.tracking?.trackWorktreeCreateSuccess('handoff'),
    onHandoff: direction => services.tracking?.trackWorktreeHandoffSuccess(direction),
  }) : undefined
  lifetime.add(() => worktrees?.dispose())
  const sessionOperations = createSessionOperations(workspace, services.session, services.sessionOperations, foundation.notices, {
    ready: appReady,
    busy: sessionBusy,
    stop: id => sending.stop(id),
    waitUntilIdle: id => {
      if (!sessionBusy(id)) return Promise.resolve(true)
      return new Promise<boolean>(resolve => {
        let settled = false
        const finish = (ok: boolean) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          unsubChat()
          unsubSending()
          resolve(ok)
        }
        const check = () => { if (!sessionBusy(id)) finish(true) }
        const unsubChat = chat.store.subscribe(check)
        const unsubSending = sending.store.subscribe(check)
        const timer = setTimeout(() => finish(!sessionBusy(id)), 5_000)
        check()
      })
    },
    closeAgentTabs: id => browserRuntime.closeAgentTabs(id), t: foundation.messages.t,
  })
  const autoArchive = services.autoArchive ? createAutoArchive(workspace, sessionOperations, {
    ready: appReady,
    busy: sessionBusy,
    asking: id => interactions.store.getState().requests.some(request => request.sessionId === id),
  }, services.autoArchive) : undefined
  lifetime.add(() => autoArchive?.dispose())
  const worktreeSettings = services.worktreeSettings ? createWorktreeSettings(services.worktreeSettings, workspace, { busy: sessionBusy, protected: id => sessionOperations.protectedForQuota(id), t: foundation.messages.t }) : undefined
  lifetime.add(() => worktreeSettings?.dispose())
  const importSettings = services.importSettings ? createImportSettings(services.importSettings, workspace) : undefined
  lifetime.add(() => importSettings?.dispose())
  const replacements = createSessionReplacements(workspace, {
    session: services.session,
    schedules: services.sessionOperations.schedules,
    ...(services.subAgent.transferInherited ? { transferSubAgents: (oldId, newId) => services.subAgent.transferInherited!(oldId, newId) } : {}),
  }, foundation.notices, {
    ready: appReady,
    occupancy: sessionOccupancy,
    history: id => chat.ensureHistory(id),
    canMovePanels: (oldId, newId) => mcpApps.canMoveSession(oldId, newId) && browserRuntime.canMoveSession(oldId, newId) && sideChats.canMoveSession(oldId, newId),
    movePanels(oldId, newId) {
      if (!browserRuntime.canMoveSession(oldId, newId)) throw new Error(foundation.messages.t('chatWorkspace.replacementUnavailable'))
      const finish = panelTransfer?.(oldId, newId)
      let completed = false
      try {
      mcpApps.moveSession(oldId, newId, workspace.messages.get(newId))
      browserRuntime.moveSession(oldId, newId)
      // 卡片已随标签迁到新会话；这个对话记的显示/隐藏也跟过去（偏好写失败只记日志）。
      void agentView.moveSession(oldId, newId)
      content.moveSession(oldId, newId)
      workbench?.moveSession(oldId, newId)
      sideChats.moveSession(oldId, newId)
      // 子 Agent内容面板归主工作区；其语义父会话可能是一起迁入的侧聊。
      subAgents.moveParent(oldId, newId, [...workspace.messages.get(newId), ...sideChats.tabsFor(newId).flatMap(tab => tab.sessionId ? workspace.messages.get(tab.sessionId) : [])])
      completed = true
      } finally { finish?.(completed) }
      automations?.follow(oldId, newId)
    },
    archived(id) { services.sessionOperations.releaseChromeGroup(id); browserRuntime.closeAgentTabs(id) },
    t: foundation.messages.t,
  })
  const threads = createThreadOps(workspace, { chat: services.chat, attachments: services.composer.attachments }, foundation.notices, {
    ready: appReady,
    busy: sessionBusy,
    canStart: sending.canStart, history: id => chat.ensureHistory(id), replace: replacements.replace, beforeSend: id => sending.gate.pass(id, 'send'), send: (snapshot, onAttempt) => sending.submitEdited(snapshot, onAttempt, activity.beginUserTurn()), onAvailabilityChange: sending.onAvailabilityChange,
    begin: () => composer.closeAnnotation(), discardSide: id => { void sideChats.discard(id) }, skills: id => composer.store.getState().skills.get(id)?.items ?? [], t: foundation.messages.t,
  })
  const quoteSources = createQuoteSources(workspace, () => foundation.notices.showNotice('error', foundation.messages.t('chat.quote.sourceMissing')))
  const sideChats: ReactSideChats = createSideChats(workspace, { chat: services.chat, session: services.session }, foundation.notices, {
    ready: appReady, history: id => chat.ensureHistory(id),
    release(id) {
      chat.releaseSession(id); interactions.dismissSession(id); threads.releaseSession(id); sending.releaseSession(id); composer.releaseSession(id); hostCommands.releaseSession(id); content.releaseSession(id)
      const replacement = replacements.store.getState().sessions.get(id)
      if (replacement && replacement.stage !== 'done') void sideChats.discard(replacement.newId)
    },
    reveal(sourceId) { for (const related of relatedSessionIds(sourceId)) browserRuntime.showPanel(related, false); subAgents.close() },
    t: foundation.messages.t,
  })
  // 无论是本窗口删除、其他窗口删除还是远程设备移除，工作区移出某会话时统一释放该会话的全部外围态与侧聊标签。
  lifetime.add(workspace.onSessionsRemoved(ids => {
    for (const id of ids) {
      services.sessionOperations.releaseChromeGroup(id)
      browserRuntime.closeAgentTabs(id)
      chat.releaseSession(id); interactions.dismissSession(id); threads.releaseSession(id); sending.releaseSession(id); composer.releaseSession(id); hostCommands.releaseSession(id); content.releaseSession(id)
      sideChats.dropSource(id)
    }
  }))
  let panelVisibility: ((id: string) => boolean) | undefined
  const chatNavigation = createChatNavigation(workspace, sideChats, foundation.notifications, () => appReady() && catalogs.getState().sessions.ready, id => isSessionVisible(id))
  function relatedSessionIds(sourceId = mainSession()): string[] {
    return sourceId ? [sourceId, ...sideChats.tabsFor(sourceId).flatMap(tab => tab.sessionId ? [tab.sessionId] : [])] : []
  }
  function browserPanelSession(): string | null {
    const ids = relatedSessionIds(), preferred = sideChats.resourceSession(mainSession())
    const order = preferred && ids.includes(preferred) ? [preferred, ...ids.filter(id => id !== preferred)] : ids
    return order.find(id => browserRuntime.store.getState().panels.has(id) && [...browserRuntime.store.getState().tabs.values()].some(tab => tab.sessionId === id)) ?? null
  }
  function mcpPanelSession(): string | null {
    const ids = relatedSessionIds(), preferred = sideChats.resourceSession(mainSession())
    const order = preferred && ids.includes(preferred) ? [preferred, ...ids.filter(id => id !== preferred)] : ids
    return order.find(id => mcpApps.store.getState().panels.has(id)) ?? null
  }
  /** 主列换了会话：收起旧会话的子 agent 面板，Goal 与画中画改看新会话。 */
  function mainSessionChanged() {
    subAgents.followMain(); goals.sync(); agentView.setCurrentSession(mainSession())
    // 主列换到哪个对话，就展开那个对话等着显示的标签：当前对话没变、只是主列从别的页回来（如「已安排」页回到聊天）时也要展开。
    // 这个通知发在右栏整理作用域的过程中（shell.ts 订阅右栏的 mainSessionId），那时的展开请求会被吞掉，所以等这一轮整理完再展开
    queueMicrotask(() => {
      if (lifetime.disposed) return
      const main = mainSession()
      if (main) browserRuntime.showPending(main)
    })
  }
  /** 主列里与主会话同时显示的会话（插件页托管的第二段对话），挂着时算看得见。 */
  const companions = new Set<string>()
  function isSessionVisible(id: string): boolean { if (companions.has(id)) return true; if (panelVisibility) return panelVisibility(id); const main = workspace.store.getState().currentSessionId; return main === id || sideChats.visibleSession(main) === id }
  lifetime.add(() => foundation.dispose())
  lifetime.add(() => workspace.dispose())
  lifetime.add(() => chat.dispose())
  lifetime.add(() => content.dispose())
  lifetime.add(() => composer.dispose())
  lifetime.add(() => { void mcpApps.dispose() })
  lifetime.add(() => browserRuntime.dispose())
  lifetime.add(() => sending.dispose())
  lifetime.add(() => goals.dispose())
  lifetime.add(() => stockCards.dispose())
  lifetime.add(() => subAgents.dispose())
  lifetime.add(() => sessionOperations.dispose())
  lifetime.add(() => replacements.dispose())
  lifetime.add(() => threads.dispose())
  lifetime.add(() => sideChats.dispose())
  lifetime.add(() => chatNavigation.dispose())
  const sessionSearch = createSessionSearch(services.session)
  lifetime.add(() => sessionSearch.dispose())
  lifetime.add(store.subscribe(() => chatNavigation.routeNotification()))
  lifetime.add(browserRuntime.store.subscribe((state, before) => {
    for (const id of state.panels) if (!before.panels.has(id)) { sideChats.activateResource(sideChats.sourceOf(id) ?? id, id); subAgents.close() }
  }))
  lifetime.add(foundation.messages.subscribe(() => { void browserRuntime.syncLabels().catch(error => logger.warn('[react:browser-runtime] labels failed', error)) }))
  lifetime.add(catalogs.subscribe(() => { foundation.refreshTray() }))
  /**
   * 托盘「运行中」与侧栏转圈同一口径：主对话自己在跑，或它在这个窗口里开着的侧聊在跑（侧聊算到主对话头上，不单列；
   * 标签关掉之后侧聊即使还在跑也不算）。主对话一直在跑期间（哪怕先是侧聊、后是它自己）序号不变、不重排，停下再开始才排回最前。
   * 会话开始或结束在跑、侧聊标签增减时重算；只是消息流式更新时集合不变，不重建托盘。
   */
  function syncTrayRunning() {
    const sourceOf = new Map<string, string>()
    for (const [source, ids] of sideChatsBySource(sideChats.store.getState().tabs.values())) for (const id of ids) sourceOf.set(id, source)
    const running = new Set<string>()
    for (const [id, state] of chat.store.getState().sessions) if (sessionRunning(state)) running.add(sourceOf.get(id) ?? id)
    let changed = false
    for (const id of [...runningSince.keys()]) if (!running.has(id)) { runningSince.delete(id); changed = true }
    for (const id of running) if (!runningSince.has(id)) { runningSince.set(id, ++runningSerial); changed = true }
    if (changed) foundation.refreshTray()
  }
  lifetime.add(chat.store.subscribe((next, before) => { if (next.sessions !== before.sessions) syncTrayRunning() }))
  lifetime.add(sideChats.store.subscribe((next, before) => { if (next.tabs !== before.tabs) syncTrayRunning() }))
  lifetime.add(() => interactions.dispose())
  lifetime.add(() => browserTools.dispose())
  // 跟随可能立即收到审批或浏览器调用：基础目录与实际执行器必须同时就绪。
  // 执行器撤销只解绑本地消费者，不用 stop 中断仍在宿主上的运行。
  const syncFollowing = () => chat.setFollowingEnabled(appReady() && browserTools.store.getState().executorReady)
  lifetime.add(store.subscribe(syncFollowing))
  lifetime.add(browserTools.store.subscribe(syncFollowing))
  /** 只扫描已创建 App 的少量会话。 */
  const mcpAppSessions = () => new Set([...mcpApps.store.getState().entries.values()].map(entry => entry.sessionId))
  // 消息被替换才归并 App（流式时每帧最多一次）；会话移除时它的消息随之移除，这里同样归并释放。
  lifetime.add(workspace.messages.store.subscribe((next, before) => {
    if (!workspace.store.getState().ready || next.messages === before.messages) return
    for (const id of mcpAppSessions()) {
      const previous = before.messages.get(id), current = next.messages.get(id)
      if (current !== previous) mcpApps.reconcile(id, current ?? [], previous ?? [])
    }
  }))
  lifetime.add(workspace.store.subscribe((next, before) => {
    if (!next.ready || next.sessions === before.sessions) return
    browserRuntime.reconcile()
    // 归档变化也要归并 App；消息变化由下面消息 store 的订阅负责。
    for (const id of mcpAppSessions()) {
      if (next.sessions.get(id)?.archived !== before.sessions.get(id)?.archived) mcpApps.reconcile(id, workspace.messages.get(id))
    }
    // 只检查有待处理交互的会话，消息增量不扫描整份目录。目录暂时缺席的主会话仍由 workspace 保留。
    for (const id of new Set(interactions.store.getState().requests.map(request => request.sessionId))) {
      const session = before.sessions.get(id)
      if (!session) continue
      const current = next.sessions.get(id)
      if (!current || (!session.archived && current.archived)) interactions.dismissSession(id)
    }
  }))

  /** 支持订阅时同步给首帧的服务；只有有效首帧才放行下一步，卸载由外层 race 解除等待。 */
  function observe<T>(subscribe: (handler: (value: T) => void) => () => void, apply: (value: T) => boolean): Promise<void> {
    let resolve!: () => void
    const first = new Promise<void>(ready => { resolve = ready })
    // 注册本身的异常必须同步向外传播，不能藏进尚未 await 的 Promise，继续发起后面的请求。
    lifetime.add(subscribe(value => {
      if (!lifetime.disposed && apply(value)) resolve()
    }))
    return first
  }

  async function initialize() {
    // 不能把这两项移到 effect 或第一个 await 后：后台 Goal/任务也可能在启动时请求交互。
    interactions.connect()
    browserTools.connect()
    void browserSettings?.connect()
    void activity.load()
    browserRuntime.connect(executor => browserTools.attach(executor))
    void agentView.connect()
    chat.connect()
    const foundationReady = foundation.connect()
    const workspaceReady = workspace.hydrate()
    const modelsReady = observe<ModelCatalogView>(handler => services.provider.onCatalogChanged(handler), models => {
      identity.setState({ models })
      workspace.applyModels(models)
      return true
    })
    // 模型目录与插件状态分别推送；任一方晚到、撤销或热替换，都按最新一对快照重新裁剪可选路由。
    lifetime.add(subscribeSubscriptionProviders(() => {
      const models = identity.getState().models
      if (models && !lifetime.disposed) workspace.applyModels(models)
    }))
    // 托管路由由扩展声明，扩展可能晚于第一份目录注册：不重算的话，上一个主体留下的选择会一直当成第三方提供方留空
    lifetime.add(subscribeManagedModelExtension(() => workspace.refreshManagedRoutes()))
    // 远程设备的模型目录随设备到来，不等它们：本机的目录齐了就能用
    lifetime.add(services.provider.onDeviceCatalogs((device, models) => workspace.applyDeviceModels(device, models)))
    const accountReady = observe<AccountSnapshot>(handler => services.auth.onAccountChanged(handler), account => {
      const before = identity.getState().account?.user
      const changed = before?.id !== account.user?.id || before?.activeCompanyId !== account.user?.activeCompanyId
      if (changed) { sending.gate.cancelAll(); capabilityLinks?.accountChanged() }
      identity.setState({ account })
      if (changed) {
        personalSettings?.accountChanged()
        modelsSettings?.accountChanged()
        getManagedModelExtension()?.onAccountChanged?.()
        dataSourcesSettings?.accountChanged()
      }
      capabilities?.market.setIdentity(account.user ? JSON.stringify([account.user.id, account.user.activeCompanyId ?? null]) : null)
      return true
    })
    const projectsReady = observe<ProjectCatalog>(handler => services.project.onCatalogChanged(handler), projects => {
      catalogs.setState({ projects })
      workspace.applyProjects(projects)
      return projects.ready
    })
    // 与原 Provider store 一致，第三方配置读取失败不阻断已登录账号的模型通道。
    // 该契约没有 AbortSignal：销毁后丢弃结果，不能声称已经取消宿主请求。
    const customReady = services.provider.listCustomProviders().then(customProviders => {
      if (!lifetime.disposed) identity.setState({ customProviders })
    }).catch(error => {
      if (lifetime.disposed) return
      identity.setState({ customProvidersError: error })
      logger.warn('[react:application] custom providers unavailable', error)
    })
    let allowSkipLogin = false
    const authPolicyReady = services.authPolicy
      ? services.authPolicy().then(policy => { allowSkipLogin = !!policy.allowSkipLogin }).catch(error => {
          logger.warn('[react:application] auth policy unavailable', error)
        })
      : Promise.resolve()
    await Promise.all([modelsReady, accountReady, projectsReady, customReady, authPolicyReady, foundationReady, workspaceReady])
    if (lifetime.disposed) return
    // 本机状态读齐再接纳有效会话目录，空占位目录不能触发新建或覆盖草稿。
    let orphanIds: string[] | undefined
    await observe<SessionCatalog>(handler => services.session.onCatalogChanged(handler), sessions => {
      if (sessions.ready && orphanIds === undefined) orphanIds = sessions.sideChats.map(session => session.id)
      catalogs.setState({ sessions })
      workspace.applyCatalog(sessions)
      // 目录先投影再消费通知，不能在 catalogs 更新而 workspace 尚未接纳目标的间隙丢定位。
      chatNavigation.routeNotification()
      return sessions.ready
    })
    if (!lifetime.disposed) await sideChats.cleanupOrphans(orphanIds ?? [])
    if (!lifetime.disposed) { automations?.connect(); capabilities?.connect(); pluginManagement?.connect(); credentialAccess?.connect(); credentialStore?.connect(); pluginTrust?.connect(); agentPresets?.connect(); featureAvailability?.connect(); hostCommands.connect(); void capabilityLinks?.connect(); await worktrees?.initialize() }
    if (!lifetime.disposed) {
      interactions.routeQuestions()
      store.setState({ phase: 'ready' })
      accountFlow?.initialize({ allowSkipLogin })
      autoArchive?.start()
      logger.info('[react:application] foundation ready')
      void importSettings?.connect()
      void automations?.suggestions?.start()
      const foregroundServices = () => {
        if (accountFlow && accountFlow.store.getState().view !== 'app') return
        dataSourcesSettings?.connect(); void ftshareMigration?.connect(); void worktreeSettings?.enforce()
      }
      foregroundServices()
      if (accountFlow) lifetime.add(accountFlow.store.subscribe((next, previous) => { if (next.view === 'app' && previous.view !== 'app') foregroundServices() }))
      if (worktreeSettings) {
        const worktreeIds = new Set<string>()
        for (const [id, session] of workspace.store.getState().sessions) {
          if (session.worktree) worktreeIds.add(id)
        }
        const buildFingerprint = () => {
          if (!worktreeIds.size) return ''
          const sessions = workspace.store.getState().sessions, chatSessions = chat.store.getState().sessions
          const entries: unknown[] = []
          for (const id of worktreeIds) {
            const session = sessions.get(id)
            if (!session?.worktree) continue
            const chatState = chatSessions.get(id)
            entries.push([session.id, session.worktree, !!session.pinned, !!session.archived, sending.isOccupied(session.id), !!chatState?.running, !!chatState?.queue.running])
          }
          return entries.length ? JSON.stringify(entries) : ''
        }
        let fingerprint = buildFingerprint()
        const scheduleQuota = () => {
          // 消息增量不触发磁盘扫描；只在绑定、保护状态或执行状态改变时补跑一轮。
          if (accountFlow && accountFlow.store.getState().view !== 'app') return
          const next = buildFingerprint()
          if (fingerprint !== next) { fingerprint = next; void worktreeSettings.enforce() }
        }
        lifetime.add(workspace.store.subscribe((next, before) => {
          if (next.sessions === before.sessions) return
          let relevant = false
          for (const id of worktreeIds) {
            const previous = before.sessions.get(id), current = next.sessions.get(id)
            if (previous === current) continue
            if (!current?.worktree) { worktreeIds.delete(id); relevant = true; continue }
            if (!previous || previous.worktree !== current.worktree || !!previous.pinned !== !!current.pinned || !!previous.archived !== !!current.archived) relevant = true
          }
          for (const [id, session] of next.sessions) {
            if (session.worktree && !worktreeIds.has(id)) { worktreeIds.add(id); relevant = true }
          }
          if (relevant) scheduleQuota()
        }))
        lifetime.add(chat.store.subscribe((next, before) => {
          if (!worktreeIds.size || next.sessions === before.sessions) return
          for (const id of worktreeIds) {
            const previous = before.sessions.get(id), current = next.sessions.get(id)
            if (previous === current) continue
            if (!!previous?.running !== !!current?.running || !!previous?.queue.running !== !!current?.queue.running) {
              scheduleQuota()
              return
            }
          }
        }))
        lifetime.add(sending.store.subscribe((next, before) => {
          if (!worktreeIds.size || next.sessions === before.sessions) return
          for (const id of worktreeIds) {
            if (before.sessions.get(id) !== next.sessions.get(id)) {
              scheduleQuota()
              return
            }
          }
        }))
      }
    }
  }

  function fail(error: unknown) {
    if (lifetime.disposed) return
    // 先记录并上报：界面已经画不下去了，收尾再出错的话就什么都留不下
    logger.error('[react:application] failed', error)
    lifetime.dispose()
    store.setState({ phase: 'failed', error })
  }

  const ready = Promise.race([initialize(), lifetime.ended]).catch(fail)

  /** 立即按当前快照回调一次，之后随开关变化回调 */
  function followFeatures(callback: (state: ReturnType<NonNullable<typeof featureAvailability>['store']['getState']>) => void) {
    if (!featureAvailability) return
    callback(featureAvailability.store.getState())
    lifetime.add(featureAvailability.store.subscribe(callback))
  }
  // 管理端判这个账号不能用远程控制时，控制别的设备也停掉；
  // 等第一份快照到了再决定，没有远程开关的服务时当作可用
  if (remoteDevices) {
    if (featureAvailability) {
      followFeatures(state => {
        if (state.ready) remoteDevices.setAvailable(!remotelyUnavailable(state.features, REMOTE_CONTROL_PACKAGE))
      })
    } else remoteDevices.setAvailable(true)
    // 因为没登录停下的远程设备，登录后自己连回去，不用用户逐台点重试
    lifetime.add(identity.subscribe((next, previous) => {
      if (next.account?.user && !previous.account?.user) remoteDevices.signedIn()
    }))
  }
  // 主进程的 Chrome 扩展（socket 服务、本机组件、其余外部浏览器 IPC）跟随同一个能力键：第一份快照到了才告诉它（之前主进程
  // 一直关着），之后只在开关真的变了时再告诉。没有远程开关的服务时不告诉，主进程保持关着
  if (featureAvailability) {
    let told: boolean | undefined
    followFeatures(state => {
      if (!state.ready) return
      const enabled = remotelyAvailable(state.features, BROWSER_EXTENSION_PACKAGE)
      if (enabled === told) return
      told = enabled
      void Promise.resolve(services.browserRuntime.chrome.setEnabled?.({ enabled }))
        .then(result => { if (result && !result.ok) logger.warn('[react:application] chrome setEnabled failed', result.error.code) })
        .catch(error => logger.warn('[react:application] chrome setEnabled failed', error))
    })
  }
  const openServerVerification = services.openServerVerification
  /** 开一轮「添加新的 Linux 服务器」；用完由调用方 dispose。没有远程设备或打不开确认页时为 undefined。 */
  const startServerSetup = remoteDevices && openServerVerification
    ? () => createServerSetup({
        remote: remoteDevices,
        openExternal: openServerVerification,
        // 由已注册的托管模型扩展判断本机当前是否有可共享给远程服务器的凭据
        canShareKey: () => {
          const account = identity.getState().account
          return (
            getManagedModelExtension()?.remoteShare?.canShare({
              signedIn: !!account?.user,
              internal: !!account?.internal,
            }) ?? false
          )
        },
      })
    : undefined
  // 页内「添加 Linux 服务器」向导的保活会话：切换页面不丢进度，主动取消、账号切换或应用释放时回收。
  const serverSetupStore = createStore<{ active: ReturnType<typeof createServerSetup> | null }>(() => ({ active: null }))
  const serverSetup = startServerSetup
    ? {
        store: serverSetupStore,
        /** 进行中的那一轮；没有，或上一轮已经接入完成时新开一轮。 */
        ensure() {
          const existing = serverSetupStore.getState().active
          if (existing && existing.store.getState().phase !== 'done') return existing
          existing?.dispose()
          const created = startServerSetup()
          serverSetupStore.setState({ active: created })
          return created
        },
        cancel() {
          const existing = serverSetupStore.getState().active
          if (!existing) return
          serverSetupStore.setState({ active: null })
          existing.dispose()
        },
      }
    : undefined
  if (serverSetup) {
    let lastAccountKey = accountKey(identity.getState().account)
    lifetime.add(
      identity.subscribe((state) => {
        const key = accountKey(state.account)
        if (key !== lastAccountKey) {
          lastAccountKey = key
          serverSetup.cancel()
        }
      })
    )
    lifetime.add(() => serverSetup.cancel())
  }
  /** 界面壳层挂入的回调：挂入与摘除时都可通知 after；摘除只在当前回调仍是自己时生效，避免撤掉后挂入的。 */
  function attachHook<T>(get: () => T | undefined, set: (value: T | undefined) => void, value: T, after?: () => void) {
    set(value)
    after?.()
    return () => { if (get() === value) { set(undefined); after?.() } }
  }
  return {
    activity, remoteDevices, startServerSetup, serverSetup, autoArchive, accountFlow, worktreeSettings, importSettings, storageSettings, dataSourcesSettings, ftshareMigration, lifeline, modelsSettings, networkSettings, personalSettings, personalization, automations, capabilityLinks, capabilities, pluginManagement, credentialAccess, credentialStore, pluginTrust, agentPresets, featureAvailability, hostCommands, browserSettings, workbench, worktrees, store, identity, catalogs, interactions, browserTools, foundation, workspace, chat, content, composer, mcpApps, browserRuntime, agentView, sending, goals, stockCards, subAgents, sessionOperations, replacements, threads, quoteSources, sideChats, chatNavigation, sessionSearch, relatedSessionIds, browserPanelSession, mcpPanelSession, isSessionVisible, ready, fail,
    attachPanelTransfer(handler: NonNullable<typeof panelTransfer>) { return attachHook(() => panelTransfer, value => { panelTransfer = value }, handler) },
    attachPanelVisibility(provider: (id: string) => boolean) { return attachHook(() => panelVisibility, value => { panelVisibility = value }, provider) },
    /** 登记一段与主会话同时显示的对话，返回撤销。同一段会话同一时刻只画一处。 */
    showCompanion(id: string) { companions.add(id); return () => { companions.delete(id) } },
    attachMainSession(provider: () => string | null) { return attachHook(() => mainSessionProvider, value => { mainSessionProvider = value }, provider, mainSessionChanged) },
    mainSessionChanged,
    dispose() {
      if (store.getState().phase === 'disposed') return
      lifetime.dispose()
      store.setState({ phase: 'disposed', error: null })
      logger.info('[react:application] disposed')
    },
  }
}

export type ReactApplication = ReturnType<typeof createApplication>

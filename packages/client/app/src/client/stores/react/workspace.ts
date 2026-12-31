import { createStore } from 'zustand/vanilla'
import type { ActiveChatReasoningEffort, DataSourceSelection, Message, PermissionMode, Project, Session, SessionDraft } from '@/types'
import type { PersistenceService } from '@/types/persistence'
import type { HostSession, SessionCatalog, SessionService } from '@/services/session.service'
import type { ProjectCatalog } from '@/services/project.service'
import type { ModelCatalogView } from '@/services/provider.service'
import type { ProviderEntry, ProviderModel } from '@/types/provider'
import { isModelAvailable, modelPermission, NO_MODEL, resolveModelSelection, selectedOrchestrator, supportedEffort, type ModelSelection } from '@/lib/model-selection'
import { getSubscriptionProviders, subscriptionAvailable } from '@/lib/subscription-providers'
import { isPermissionMode, isReasoningEffort } from '@/lib/session-validation'
import { unlisted } from '@/lib/session-app'
import { isUnread } from '@/lib/sidebar-sessions'
import {
  defaultPinnedOrder,
  moveProjectWithinDevice,
  pinnedProjectKey,
  pinnedSessionKey,
  reorderPinnedOrder,
  sanitizePinnedOrder,
  type PinnedItemKey,
} from '@/lib/sidebar-order'
import { restoreQueueModeEnabled } from '@/lib/message-queue'
import { createLifetime } from '@/lib/lifetime'
import type { SavedScrollPosition } from '@/lib/conversation-scroll'
import { createSessionMessages } from './session-messages'
import { logger } from '@/lib/logger'
import { composeLocalState, localStateOf, moveLocalState, restoreLocalState, splitLocalState, importedLocalState, legacyUnread, fillLocalState, SESSION_DRAFT_FIELDS, SESSION_LOCAL_FIELDS, SESSION_LOCAL_STATE_KEY, type SessionLocalState } from '../session-local-state'

interface WorkspaceState {
  hydrated: boolean
  ready: boolean
  projects: readonly Project[]
  currentProjectId: string | null
  /** 侧边栏置顶区的混排顺序（`session:<id>` 与 `project:<id>`）；为空时沿用默认顺序（置顶对话在上、置顶项目在下）。 */
  pinnedOrder: readonly PinnedItemKey[]
  sessions: ReadonlyMap<string, Session>
  sessionIds: readonly string[]
  sideChatIds: readonly string[]
  currentSessionId: string | null
  previewArchivedId: string | null
  /** 本机的模型目录与新对话默认用的模型；远程设备的在 {@link WorkspaceState.deviceModels}，按会话所在的设备取用 {@link modelsOn}。 */
  models: ModelCatalogView
  selection: ModelSelection
  /** 已安排任务和设置引导对话；与应用创建的会话一样，不能从本地订阅选模型。 */
  scheduledSessionIds: ReadonlySet<string>
  /** 各台远程设备的模型目录与默认模型：远程会话用的是那台机器的模型路由。还没收到目录的设备不在其中。 */
  deviceModels: ReadonlyMap<string, DeviceModels>
  defaultEffort: ActiveChatReasoningEffort
  defaultPermission: PermissionMode
  /** 新建对话时联网搜索的初始值（设置页「个性化」）；只影响之后新建的对话，已有对话按各自的开关。 */
  defaultWebSearch: boolean
  defaultDataSelections: readonly DataSourceSelection[]
  showReasoning: boolean
  queueModeEnabled: boolean
  updatingSettings: ReadonlySet<string>
  operatingSessionIds: ReadonlySet<string>
  /** 正在创建并绑定工作树的会话（首次发送或从标题栏新建）。 */
  settingUpWorktreeIds: ReadonlySet<string>
  blockedProjects: ReadonlySet<string>
}

/** 一台设备的模型目录，与在它上面新建对话时默认用的模型（目录里没有可用模型时为空串）。 */
export interface DeviceModels {
  models: ModelCatalogView
  selection: ModelSelection
}

const NO_MODELS: DeviceModels = Object.freeze({
  models: { providers: [], defaultSelection: NO_MODEL },
  selection: NO_MODEL,
})

/**
 * 会话所在设备的模型目录与默认模型：本机（`device` 为 undefined）的是 `models`、`selection`，远程设备的是它自己的目录，
 * 还没收到时为空（选择器里没有可选的模型，发送前的校验也不放行）。选择器、推理强度、发送前的校验都按它取，不混用本机的目录。
 */
export function modelsOn(state: WorkspaceState, device: string | undefined, sessionId?: string): DeviceModels {
  if (device !== undefined) return state.deviceModels.get(device) ?? NO_MODELS
  const restricted = sessionId && (state.scheduledSessionIds.has(sessionId) || state.sessions.get(sessionId)?.app)
  return { models: restricted ? withoutSubscriptions(state.models) : state.models, selection: state.selection }
}

/**
 * 会话此刻生效的选择（规则见 {@link resolveModelSelection}），没有可用的时为 {@link NO_MODEL}。显示、发送前的校验与真正发出去的
 * 都读这一个，免得按钮上写着一个模型、发出去的是另一个。
 *
 * 已安排任务的会话不改用账号默认模型：任务按会话记着的模型运行，在这里发一条消息就会把默认模型记进去，等于替任务换了模型。
 */
export function sessionSelectionOf(state: WorkspaceState, id: string): ModelSelection {
  const session = state.sessions.get(id)
  if (!session) return NO_MODEL
  const { models, selection } = modelsOn(state, session.device, id)
  const catalog = state.scheduledSessionIds.has(id) ? { providers: models.providers } : models
  return resolveModelSelection(catalog, { providerName: session.selectedProviderName, model: session.selectedModel }, selection)
}

/** 会话此刻用的模型与所属服务商（见 {@link sessionSelectionOf}）；没有可用的选择时两项都没有。 */
export function sessionModelOf(state: WorkspaceState, id: string): { provider?: ProviderEntry; model?: ProviderModel } {
  const session = state.sessions.get(id)
  if (!session) return {}
  const choice = sessionSelectionOf(state, id)
  const provider = modelsOn(state, session.device, id).models.providers.find(item => item.name === choice.providerName)
  return { provider, model: provider?.models.find(item => item.id === choice.model) }
}

// 选择器用目录引用订阅 Zustand。同一份目录的受限视图必须稳定，不能在每次 getSnapshot 时新建。
const restrictedCatalogs = new WeakMap<ModelCatalogView, ModelCatalogView>()
function withoutSubscriptions(models: ModelCatalogView): ModelCatalogView {
  let filtered = restrictedCatalogs.get(models)
  if (!filtered) {
    const providers = models.providers.filter(p => !p.subscription)
    filtered = providers.length === models.providers.length ? models : { ...models, providers }
    restrictedCatalogs.set(models, filtered)
  }
  return filtered
}

/**
 * 新会话不继承订阅。曾选订阅，或选过的第三方提供方消失、模型下线时都留空，不能改走其他计费来源；选过的账号托管路由失效时
 * 改用账号默认模型（同已有会话，见 {@link resolveModelSelection}），本次运行里选过的与宿主存着的按同一规则，切换组织后重启与否结果一致。
 * 只有确实从未选择过，才按原规则选第一条普通路由。Orchestrator 的默认项仍按同一路由上的规划模型定位。
 */
function defaultSelection(models: ModelCatalogView, chosen: ModelSelection | undefined): ModelSelection {
  const preferred = chosen ?? models.defaultSelection
  if (!preferred?.providerName && !preferred?.model) {
    const first = models.providers.find(provider => !provider.subscription && provider.models.length)
    return first ? { providerName: first.name, model: first.models[0].id } : NO_MODEL
  }
  const provider = models.providers.find(p => p.name === preferred.providerName)
  if (provider?.subscription) return NO_MODEL
  const orchestrator = !chosen && models.defaultOrchestrator ? provider?.models.find(m => m.id === models.defaultOrchestrator && m.orchestrator) : undefined
  return resolveModelSelection(models, orchestrator ? { providerName: preferred.providerName, model: orchestrator.id } : preferred, NO_MODEL)
}

/** 没有草稿的会话统一返回这一份，订阅者拿到的引用稳定。 */
export const NO_DRAFT: SessionDraft = Object.freeze({})
const DRAFT_FIELDS: ReadonlySet<string> = new Set(SESSION_DRAFT_FIELDS)

const CURRENT_KEY = 'session:current-id'
/** 侧边栏置顶区（置顶对话 + 置顶项目）的混排顺序，仅存本机偏好。 */
const PINNED_ORDER_KEY = 'sidebar:pinned-order'
/** 新对话联网搜索的初始值；没有存过时为开（与宿主没有记录时的默认一致）。 */
const WEB_SEARCH_DEFAULT_KEY = 'session:web-search-default'
const same = (a: unknown, b: unknown) => Object.is(a, b) || JSON.stringify(a) === JSON.stringify(b)

function sameStringArray(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false
  }
  return true
}

function sameModel(a: HostSession['model'], b: HostSession['model']): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.providerName === b.providerName && a.model === b.model && a.reasoningEffort === b.reasoningEffort
}

function sameContextUsage(a: Session['contextUsage'] | null, b: Session['contextUsage'] | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.activeContextTokens === b.activeContextTokens && a.modelContextWindow === b.modelContextWindow
}

function sameSessionApp(a: Session['app'] | null, b: Session['app'] | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.profile === b.profile && a.listed === b.listed
}

function sameReadState(a: Session['readState'], b: Session['readState']): boolean {
  if (a === b) return true
  if (!a || !b) return false
  if (a.readAt !== b.readAt || a.markedUnread !== b.markedUnread) return false
  if (a.lastTurnEnd === b.lastTurnEnd) return true
  if (!a.lastTurnEnd || !b.lastTurnEnd) return false
  return a.lastTurnEnd.at === b.lastTurnEnd.at && a.lastTurnEnd.reason === b.lastTurnEnd.reason
}

function sameDataSourceSelections(
  a: readonly DataSourceSelection[] | undefined,
  b: readonly DataSourceSelection[] | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let index = 0; index < a.length; index += 1) {
    const left = a[index]!, right = b[index]!
    if (left === right) continue
    if (left.sourceId !== right.sourceId || !sameStringArray(left.categoryIds, right.categoryIds)) return false
  }
  return true
}

/** 启动时恢复的位置：已有会话写原 id 字符串（与旧偏好兼容），停在新对话页写结构化标记以区分「从未选过」。 */
type SavedCurrent = { kind: 'session'; id: string } | { kind: 'new'; projectId: string | null }
function parseSavedCurrent(raw: unknown): SavedCurrent | null {
  if (typeof raw === 'string' && raw.length > 0) return { kind: 'session', id: raw }
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    const record = raw as { kind?: unknown; projectId?: unknown }
    if (record.kind === 'new') {
      return { kind: 'new', projectId: typeof record.projectId === 'string' && record.projectId.length > 0 ? record.projectId : null }
    }
  }
  return null
}

/**
 * 会话水合只消费应用已有的目录流；历史读取和运行由上层应用接线，不由组件创建。
 * 本机数据先读齐再接纳会话目录，因此慢水合期间的操作被明确拒绝，不会被旧快照覆盖。
 */
export function createWorkspace(persistence: PersistenceService, service: Pick<SessionService, 'create' | 'selectModel' | 'setPermissionMode' | 'setWebSearchEnabled' | 'setDataSourceSelections' | 'markRead' | 'markUnread'>, t: (key: string) => string) {
  const lifetime = createLifetime(error => logger.error('[react:workspace] cleanup failed', error))
  const store = createStore<WorkspaceState>(() => ({
    hydrated: false, ready: false, projects: [], currentProjectId: null, pinnedOrder: [],
    sessions: new Map(), sessionIds: [], sideChatIds: [], currentSessionId: null, previewArchivedId: null,
    models: NO_MODELS.models, selection: NO_MODELS.selection, deviceModels: new Map(), scheduledSessionIds: new Set(),
    defaultEffort: 'medium', defaultPermission: 'autoReview', defaultWebSearch: true, defaultDataSelections: [], showReasoning: false, queueModeEnabled: true, updatingSettings: new Set(), operatingSessionIds: new Set(), settingUpWorktreeIds: new Set(), blockedProjects: new Set(),
  }))
  /** 会话所属项目仍存在就沿用它，否则回到无项目。 */
  const existingProjectId = (projectId: string | null | undefined) =>
    projectId && store.getState().projects.some(p => p.id === projectId) ? projectId : null
  // 消息不挂在会话对象上（见 session-messages.ts）；会话被移除时一并丢掉它的消息，各条移除路径不必各自记得清理。
  const sessionMessages = createSessionMessages()
  lifetime.add(sessionMessages.dispose)
  /** 会话永久删除或随远程设备移除时的外部清理订阅点（供应用层统一释放本窗口与跨窗口的流式态、交互卡片与侧聊标签）。 */
  const removedListeners = new Set<(ids: readonly string[]) => void>()
  const notifyRemoved = (ids: readonly string[]) => {
    if (!ids.length || lifetime.disposed) return
    for (const listener of removedListeners) listener(ids)
  }
  /**
   * 各会话的临时阅读位置（仅内存、不落盘）：只有用户主动上滚离开底部时记录，贴底态清除（`undefined` 即贴底）。
   * 切回时校验内容指纹与离开时长，重启应用后默认全部看最新消息；滚动时高频读写且不驱动渲染，不放进响应式状态。
   */
  const scrollPositions = new Map<string, SavedScrollPosition>()
  /**
   * 各会话输入框的草稿与输入历史：每次按键都会写，单独一个 store，不改动会话对象，只看会话元数据的订阅者不因打字被唤醒。
   * 与会话对象上的 worktree 两项合成本机状态一起防抖写盘（session-local-state.ts）。
   */
  const draftStore = createStore<{ drafts: ReadonlyMap<string, SessionDraft> }>(() => ({ drafts: new Map() }))
  const draftOf = (id: string) => draftStore.getState().drafts.get(id) ?? NO_DRAFT
  /** 写入若干会话的草稿；内容没变的跳过，全空的移除，只发布一次。 */
  function writeDrafts(entries: Iterable<readonly [string, SessionDraft]>) {
    let drafts: Map<string, SessionDraft> | undefined
    for (const [id, value] of entries) {
      const draft = Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as SessionDraft
      const empty = !Object.keys(draft).length, current = (drafts ?? draftStore.getState().drafts).get(id)
      if (empty ? current === undefined : current !== undefined && same(current, draft)) continue
      drafts ??= new Map(draftStore.getState().drafts)
      if (empty) drafts.delete(id)
      else drafts.set(id, draft)
    }
    if (drafts) draftStore.setState({ drafts })
  }
  const patchDraft = (id: string, patch: SessionDraft) => writeDrafts([[id, { ...draftOf(id), ...patch }]])
  lifetime.add(store.subscribe((state, previous) => {
    if (state.sessions === previous.sessions) return
    const removed = new Set<string>()
    for (const id of previous.sessions.keys()) if (!state.sessions.has(id)) removed.add(id)
    if (!removed.size) return
    sessionMessages.remove(removed)
    for (const id of removed) scrollPositions.delete(id)
    writeDrafts([...removed].map(id => [id, NO_DRAFT] as const))
  }))
  let hydration: Promise<void> | undefined
  let savedStates: Record<string, unknown> = {}
  let savedCurrent: SavedCurrent | null = null
  let pinnedIds: string[] = []
  let hostProjects: ProjectCatalog['projects'] = []
  let projectChosen = false
  let projectsReceived = false
  const hostById = new Map<string, HostSession>()
  const pendingModels = new Map<string, object>()
  const pendingSettings = new Map<string, object>()
  const confirmedSettings = new Map<string, unknown>()
  const hostWrites = new Map<string, Promise<void>>()
  const unconfirmedCreations = new Set<string>()
  const operations = new Map<string, () => void>()
  const releasedSideChats = new Set<string>()
  /** 用户在各设备上最近选过的模型；失效后也保留记录：曾选订阅的新会话留空而非改用另一个来源，切回原组织时能恢复。 */
  const chosen = new Map<string | undefined, ModelSelection>()
  let writes = Promise.resolve()
  let localTimer: ReturnType<typeof setTimeout> | undefined
  let localDirty = false
  /**
   * 旧版记在本机偏好里的未读（`unreadAfterStream`）：升级后第一次拿到目录时各标一次未读交给宿主，之后偏好里不再有这个字段。
   */
  let legacyUnreadIds = new Set<string>()

  function persist(write: () => Promise<void>) {
    // 已接受的本机快照按顺序写完；销毁只阻止新操作，不能丢掉正在排队的最后一次草稿/偏好。
    const result = writes.then(write)
    writes = result.catch(error => { logger.warn('[react:workspace] persistence failed', error) })
    return result
  }
  function flushLocal() {
    clearTimeout(localTimer)
    localTimer = undefined
    if (lifetime.disposed || !store.getState().ready || !localDirty) return writes
    localDirty = false
    const state = store.getState(), snapshot = { ...savedStates }
    for (const id of state.sessionIds) {
      const session = state.sessions.get(id)!
      if (session.pending) continue
      const local = localStateOf(composeLocalState(session, draftOf(id)))
      if (local) snapshot[id] = structuredClone(local)
      else delete snapshot[id]
    }
    // 目录中暂时没有的记录原样保留；不能拿当前内存里的会话集合覆盖整个偏好键。
    savedStates = snapshot
    return persist(() => persistence.set(SESSION_LOCAL_STATE_KEY, snapshot)).catch(error => {
      localDirty = true
      throw error
    })
  }
  function scheduleLocal() {
    localDirty = true
    if (localTimer !== undefined || lifetime.disposed) return
    localTimer = setTimeout(() => { void flushLocal().catch(() => {}) }, 800)
  }
  function updateSession(id: string, patch: Partial<Session>) {
    const state = store.getState(), previous = state.sessions.get(id)
    if (!previous || Object.entries(patch).every(([key, value]) => same(previous[key as keyof Session], value))) return
    store.setState({ sessions: new Map(state.sessions).set(id, { ...previous, ...patch }) })
  }
  /** 按目录与最近的选择重算这台设备上新对话的默认模型。 */
  function reconcileModel(device: string | undefined) {
    const state = store.getState()
    if (device === undefined) {
      const selection = defaultSelection(state.models, chosen.get(undefined))
      if (!same(selection, state.selection)) store.setState({ selection })
      return
    }
    const current = state.deviceModels.get(device)
    if (!current) return
    const selection = defaultSelection(current.models, chosen.get(device))
    if (!same(selection, current.selection)) store.setState({ deviceModels: new Map(state.deviceModels).set(device, { ...current, selection }) })
  }
  function chooseSessionModel(session: Session) {
    if (isModelAvailable(modelsOn(store.getState(), session.device, session.id).models.providers, session.selectedProviderName, session.selectedModel)) {
      chosen.set(session.device, { providerName: session.selectedProviderName!, model: session.selectedModel! })
      reconcileModel(session.device)
    }
  }
  /** 列在侧栏与搜索里的会话：外部应用声明不列出的不在其中（仍在目录里，经通知等入口打开时只读）。 */
  function visibleIds(sessions = store.getState().sessions, ids = store.getState().sessionIds) {
    return ids.filter(id => { const s = sessions.get(id)!; return !s.pending && !s.archived && !unlisted(s) })
      .sort((a, b) => Number(!!sessions.get(b)!.pinned) - Number(!!sessions.get(a)!.pinned) || sessions.get(b)!.updatedAt - sessions.get(a)!.updatedAt)
  }
  /**
   * 已读、未读交给宿主，界面先按预期改好，失败时退回宿主的值。
   * 只在确实未读时才标已读，打开会话不会每次都写宿主的登记。宿主不记已读的会话（readState 为空）不处理。
   */
  function markRead(id: string) {
    const session = store.getState().sessions.get(id), readState = session?.readState
    if (lifetime.disposed || !readState || !isUnread(readState)) return
    updateSession(id, { readState: { ...readState, markedUnread: false, readAt: Math.max(readState.readAt, readState.lastTurnEnd?.at ?? 0) } })
    service.markRead(id).catch(error => revertRead(id, 'read', error))
  }
  function markUnread(id: string) {
    const session = store.getState().sessions.get(id), readState = session?.readState
    if (lifetime.disposed || !readState || readState.markedUnread) return
    updateSession(id, { readState: { ...readState, markedUnread: true } })
    service.markUnread(id).catch(error => revertRead(id, 'unread', error))
  }
  function revertRead(id: string, action: 'read' | 'unread', error: unknown) {
    logger.warn('[react:workspace] read state failed', { sessionId: id, action, error })
    if (!lifetime.disposed && hostById.has(id)) updateSession(id, { readState: hostById.get(id)!.readState })
  }
  /** 旧版的本机未读交给宿主：目录里有、宿主记已读的本机会话标一次未读；偏好里的字段随下一次写盘去掉。 */
  function migrateLegacyUnread() {
    if (!legacyUnreadIds.size) return
    for (const id of legacyUnreadIds) {
      const session = store.getState().sessions.get(id)
      if (session?.readState && session.device === undefined && id !== store.getState().currentSessionId) markUnread(id)
      const saved = savedStates[id]
      if (saved && typeof saved === 'object') delete (saved as Record<string, unknown>).unreadAfterStream
    }
    legacyUnreadIds = new Set()
    scheduleLocal()
  }
  function persistCurrent() {
    const state = store.getState(), id = state.currentSessionId, session = id ? state.sessions.get(id) : undefined
    // 只读来源预览不覆盖用户上一次普通聊天的恢复位置，也不改变归档标记。
    if (id && state.previewArchivedId === id && session?.archived) return Promise.resolve()
    if (!id || !session) return persist(() => persistence.remove(CURRENT_KEY))
    const value = session.pending ? { kind: 'new' as const, projectId: session.projectId } : id
    return persist(() => persistence.set(CURRENT_KEY, value))
  }
  function selectSession(id: string, readOnlyArchived = false) {
    const state = store.getState(), session = state.sessions.get(id)
    if (lifetime.disposed || !state.ready || !state.sessionIds.includes(id) || !session || (session.archived && !readOnlyArchived)) return false
    const previewArchivedId = readOnlyArchived && session.archived ? id : null
    if (state.currentSessionId === id && state.previewArchivedId === previewArchivedId) return true
    store.setState({ currentSessionId: id, previewArchivedId })
    chooseSessionModel(session)
    markRead(id)
    void persistCurrent().catch(() => {})
    void flushLocal().catch(() => {})
    return true
  }
  /**
   * 首页之外的待发新对话（如已安排页「使用 FtAi 设置」）：同样是 pending，第一次发送时才在所选项目建会话；
   * 但不当首页当前会话，「新对话」也不复用它，免得两处共用同一份草稿。最多一份，再建时原样复用。
   * 只在本机：已安排任务由本机宿主调度，建在远程设备上的任务本机看不到，所以不能换到远程项目。
   */
  const detachedDrafts = new Set<string>()
  /**
   * 把待发草稿放到某个项目与设备上（`device` 为 undefined 是本机；有项目时须是项目所在的那台）。
   * 换了设备，模型跟着换成那台的默认：两台的模型路由各不相同。工作树计划只对原来的项目有效，一并撤掉。
   */
  function placeDraft(draft: Session, projectId: string | null, device: string | undefined) {
    if (draft.projectId === projectId && draft.device === device) return
    const { selection } = modelsOn(store.getState(), device)
    const moved = draft.device === device ? {} : { selectedProviderName: selection.providerName || undefined, selectedModel: selection.model || undefined }
    updateSession(draft.id, { projectId, device, ...moved, worktreePlan: undefined })
    if (store.getState().currentSessionId === draft.id) void persistCurrent().catch(() => {})
  }
  /** 此刻能不能改这份草稿的项目或设备：还没发出、没在建工作树，原项目也没在归档或移除。 */
  function movableDraft(id: string) {
    const state = store.getState(), session = state.sessions.get(id)
    if (lifetime.disposed || !session?.pending || state.operatingSessionIds.has(id) || (session.projectId && state.blockedProjects.has(session.projectId))) return null
    return session
  }
  /**
   * 新对话：有项目时在项目所在的设备上，否则在 `device`（远程设备）或本机。草稿只有一份，再点新对话时换到新的项目与设备。
   */
  function newChat(projectId: string | null = null, automaticFallback = false, device?: string) {
    const state = store.getState()
    const project = projectId === null ? undefined : state.projects.find(p => p.id === projectId)
    if (lifetime.disposed || !state.ready || (!automaticFallback && projectId && state.blockedProjects.has(projectId)) || (projectId !== null && !project)) return false
    const target = project ? project.device : device
    const existing = state.sessionIds.map(id => state.sessions.get(id)!).find(s => s.pending && !detachedDrafts.has(s.id))
    if (existing) {
      placeDraft(existing, projectId, target)
      selectSession(existing.id)
    } else {
      const { selection } = modelsOn(state, target)
      const session: Session = {
        id: `session-${crypto.randomUUID()}`, title: t('session.newChat'), projectId, updatedAt: Date.now(), pending: true,
        ...(target === undefined ? {} : { device: target }),
        webSearchEnabled: state.defaultWebSearch, permissionMode: state.defaultPermission,
        dataSourceSelections: state.defaultDataSelections.length ? structuredClone([...state.defaultDataSelections]) : undefined,
        selectedProviderName: selection.providerName || undefined, selectedModel: selection.model || undefined,
      }
      store.setState({ sessions: new Map(state.sessions).set(session.id, session), sessionIds: [session.id, ...state.sessionIds], currentSessionId: session.id, previewArchivedId: null })
      void persistCurrent().catch(() => {})
    }
    return true
  }
  function applyProjects() {
    const state = store.getState(), pinned = new Set(pinnedIds)
    const all = hostProjects.map(p => ({ ...p, ...(pinned.has(p.id) ? { pinned: true } : {}) }))
    const pinnedById = new Map(all.filter(p => p.pinned).map(p => [p.id, p]))
    const orderedPinned = pinnedIds.map(id => pinnedById.get(id)).filter((p): p is Project => !!p)
    const projects = [...orderedPinned, ...all.filter(p => !p.pinned)]
    const initial = state.hydrated && projectsReceived && !projectChosen
    const currentProjectId = state.currentProjectId && projects.some(p => p.id === state.currentProjectId) ? state.currentProjectId : initial ? projects[0]?.id ?? null : null
    if (initial) projectChosen = true
    if (!same(projects, state.projects) || currentProjectId !== state.currentProjectId) store.setState({ projects, currentProjectId })
  }
  /** 尚未保存过混排顺序时，先用当前已置顶会话与项目补齐基线，避免新置顶一项把旧项反超到前面。 */
  function seedPinnedOrder(excludeKey?: PinnedItemKey): PinnedItemKey[] {
    const current = store.getState().pinnedOrder
    if (current.length) return [...current]
    const state = store.getState()
    const pinnedSessions = visibleIds(state.sessions, state.sessionIds)
      .map(id => state.sessions.get(id)!)
      .filter(s => !!s.pinned)
    const pinnedProjects = state.projects.filter(p => !!p.pinned)
    return defaultPinnedOrder(pinnedSessions, pinnedProjects).filter(key => key !== excludeKey)
  }
  function setPinnedOrder(next: readonly PinnedItemKey[], persistChange = true): Promise<void> | null {
    const prev = store.getState().pinnedOrder
    if (sameStringArray(prev, next)) return null
    const snapshot = [...next]
    store.setState({ pinnedOrder: snapshot })
    if (!persistChange) return null
    return persist(() => persistence.set(PINNED_ORDER_KEY, snapshot))
  }
  function promotePinnedKey(key: PinnedItemKey) {
    const base = seedPinnedOrder(key).filter(item => item !== key)
    return setPinnedOrder([key, ...base])
  }
  function removePinnedKey(key: PinnedItemKey) {
    const current = store.getState().pinnedOrder
    if (!current.includes(key)) return null
    return setPinnedOrder(current.filter(item => item !== key))
  }
  /** `restored` 收集新会话从偏好里还原出的草稿，由调用方在发布会话之前一并写入草稿 store。 */
  function fromHost(host: HostSession, previous: Session | undefined, sideChat: boolean, restored: Map<string, SessionDraft>): Session {
    let session = previous ?? {
      id: host.id, projectId: host.projectId, title: t('session.newSession'), updatedAt: host.updatedAt,
      webSearchEnabled: true, permissionMode: store.getState().defaultPermission, ...(sideChat ? { ephemeralKind: 'sideChat' as const } : {}),
    }
    if (!previous && !sideChat) {
      const saved = Object.prototype.hasOwnProperty.call(savedStates, host.id) ? structuredClone(savedStates[host.id]) : undefined, local: SessionLocalState = {}
      restoreLocalState(local, saved)
      const { draft, session: fields } = splitLocalState(local)
      if (fields.worktree !== undefined) session.worktree = fields.worktree
      if (fields.worktreeCreationFailure !== undefined) session.worktreeCreationFailure = fields.worktreeCreationFailure
      if (Object.keys(draft).length) restored.set(host.id, draft)
      if (host.title === null && session.worktreeCreationFailure?.request) session.title = t('worktree.creationFailedSessionTitle')
    }
    const before = hostById.get(host.id)
    const deviceChanged = !before || before.device !== host.device
    const titleChanged = !before || before.title !== host.title
    const cwdChanged = !before || before.cwd !== host.cwd
    const projectIdChanged = !before || before.projectId !== host.projectId
    const updatedAtChanged = !before || before.updatedAt !== host.updatedAt
    const archivedChanged = !before || before.archived !== host.archived
    const pinnedChanged = !before || before.pinned !== host.pinned
    const contextUsageChanged = !before || !sameContextUsage(before.contextUsage, host.contextUsage)
    const appChanged = !before || !sameSessionApp(before.app, host.app)
    const agentPresetChanged = !before || before.agentPreset !== host.agentPreset
    const readStateChanged = !before || !sameReadState(before.readState, host.readState)
    const modelChanged = !before || !sameModel(before.model, host.model)
    const permissionModeChanged = !before || before.permissionMode !== host.permissionMode
    const webSearchEnabledChanged = !before || before.webSearchEnabled !== host.webSearchEnabled
    const dataSourceSelectionsChanged = !before || !sameDataSourceSelections(before.dataSourceSelections, host.dataSourceSelections)
    const hostChanged = deviceChanged || titleChanged || cwdChanged || projectIdChanged || updatedAtChanged || archivedChanged || pinnedChanged
      || contextUsageChanged || appChanged || agentPresetChanged || readStateChanged || modelChanged || permissionModeChanged || webSearchEnabledChanged || dataSourceSelectionsChanged
    // 宿主字段无任何变化且非新建/待转正草稿时，跳过 structuredClone 与 patch 分配并保留原 Session 引用。
    if (previous && !previous.pending && !hostChanged) return previous

    // 待发草稿且尚未见过宿主记录时，宿主值不覆盖用户在草稿里的选择。
    const adoptable = !previous?.pending || !!before
    let patch: Partial<Session> | undefined
    const assignScalar = <K extends keyof Session>(key: K, value: Session[K]) => {
      if (!Object.is(session[key], value)) { patch ??= {}; patch[key] = value }
    }
    if (deviceChanged) assignScalar('device', host.device)
    if (titleChanged && host.title !== null) assignScalar('title', host.title)
    if (cwdChanged) assignScalar('cwd', host.cwd)
    if (projectIdChanged && adoptable) assignScalar('projectId', host.projectId)
    if (updatedAtChanged) assignScalar('updatedAt', host.updatedAt)
    if (archivedChanged) assignScalar('archived', host.archived || undefined)
    if (pinnedChanged) assignScalar('pinned', host.pinned || undefined)
    if (contextUsageChanged) {
      const value = host.contextUsage ?? undefined
      if (!sameContextUsage(session.contextUsage, value)) { patch ??= {}; patch.contextUsage = value }
    }
    if (appChanged) {
      const value = host.app ?? undefined
      if (!sameSessionApp(session.app, value)) { patch ??= {}; patch.app = value }
    }
    if (agentPresetChanged && adoptable) assignScalar('agentPreset', host.agentPreset ?? undefined)
    if (readStateChanged) {
      if (!sameReadState(session.readState, host.readState)) { patch ??= {}; patch.readState = host.readState }
    }
    // 只同步宿主真正变化的字段；等待本机最新模型写入时，旧目录不能盖掉新选择。
    if (modelChanged && host.model && !pendingModels.has(host.id) && adoptable) {
      assignScalar('selectedProviderName', host.model.providerName); assignScalar('selectedModel', host.model.model)
      if (host.model.reasoningEffort) assignScalar('reasoningEffort', host.model.reasoningEffort)
    }
    if (permissionModeChanged && !pendingSettings.has(`${host.id}:permissionMode`) && host.permissionMode && adoptable) assignScalar('permissionMode', host.permissionMode)
    if (webSearchEnabledChanged && !pendingSettings.has(`${host.id}:webSearchEnabled`) && adoptable) assignScalar('webSearchEnabled', host.webSearchEnabled)
    if (dataSourceSelectionsChanged && !pendingSettings.has(`${host.id}:dataSourceSelections`) && adoptable) {
      const value = host.dataSourceSelections.length ? host.dataSourceSelections : undefined
      if (!sameDataSourceSelections(session.dataSourceSelections, value)) {
        patch ??= {}
        patch.dataSourceSelections = value ? structuredClone(value) : undefined
      }
    }
    if (session.pending) assignScalar('pending', false)
    if (hostChanged) hostById.set(host.id, structuredClone(host))
    if (patch) session = { ...session, ...patch }
    return session
  }

  /** 同会话的宿主写入串行排队；返回的 promise 由调用方在结束时交给 dequeueHostWrite 出队。 */
  function enqueueHostWrite(id: string, task: () => Promise<void>) {
    const promise = (hostWrites.get(id) ?? Promise.resolve()).catch(() => {}).then(async () => { if (!lifetime.disposed) await task() })
    hostWrites.set(id, promise)
    return promise
  }
  const dequeueHostWrite = (id: string, promise: Promise<void>) => { if (hostWrites.get(id) === promise) hostWrites.delete(id) }
  async function hostWritesSettled(id: string) {
    // 等待期间还可能有新的设置写入；只等最初那一份会让发送抢在后来的开关前面。
    while (hostWrites.has(id)) await hostWrites.get(id)
  }
  /** 同会话的设置按点击顺序落到宿主；旧失败只回滚仍属于它的字段，不能覆盖后来选择。 */
  async function writeSetting<K extends 'permissionMode' | 'webSearchEnabled' | 'dataSourceSelections'>(id: string, key: K, value: Session[K], write: () => Promise<void>) {
    const session = store.getState().sessions.get(id)
    if (lifetime.disposed || !store.getState().ready || !session || store.getState().operatingSessionIds.has(id)) return false
    const previous = session[key], token = {}, identity = `${id}:${key}`
    if (!pendingSettings.has(identity)) confirmedSettings.set(identity, previous)
    updateSession(id, { [key]: structuredClone(value) })
    if (session.pending) return true
    pendingSettings.set(identity, token)
    store.setState({ updatingSettings: new Set(store.getState().updatingSettings).add(identity) })
    const promise = enqueueHostWrite(id, write)
    try {
      await promise
      if (!lifetime.disposed) {
        confirmedSettings.set(identity, value)
        const currentHost = hostById.get(id)
        if (currentHost && key === 'permissionMode') hostById.set(id, { ...currentHost, permissionMode: (value as PermissionMode | undefined) ?? null })
      }
      return !lifetime.disposed
    }
    catch (error) {
      if (!lifetime.disposed && pendingSettings.get(identity) === token) updateSession(id, { [key]: confirmedSettings.get(identity) })
      logger.warn('[react:workspace] setting failed', { sessionId: id, key, error })
      return false
    } finally {
      if (pendingSettings.get(identity) === token) {
        pendingSettings.delete(identity); confirmedSettings.delete(identity)
        if (!lifetime.disposed) { const updating = new Set(store.getState().updatingSettings); updating.delete(identity); store.setState({ updatingSettings: updating }) }
      }
      dequeueHostWrite(id, promise)
    }
  }

  function canTransferLocalState(oldId: string, newId: string) {
    const state = store.getState(), from = state.sessions.get(oldId), to = state.sessions.get(newId)
    if (lifetime.disposed || !from || !to || oldId === newId) return false
    // 目标必须是尚未承接本机编辑的新会话，不能覆盖用户在等待分叉时另写的草稿或绑定。
    const local = composeLocalState(to, draftOf(newId))
    return SESSION_LOCAL_FIELDS.every(field => local[field] === undefined || local[field] === '' || local[field] === false || (Array.isArray(local[field]) && local[field].length === 0))
  }
  async function selectModel(id: string, choice: ModelSelection) {
    const state = store.getState(), session = state.sessions.get(id)
    const { providers } = modelsOn(state, session?.device, id).models
    if (lifetime.disposed || !state.ready || !session || state.operatingSessionIds.has(id) || !isModelAvailable(providers, choice.providerName, choice.model)) return false
    // Orchestrator 会话不接受 Goal：选它时撤掉还没发出的目标草稿。
    updateSession(id, { selectedProviderName: choice.providerName, selectedModel: choice.model })
    if (selectedOrchestrator(providers, choice) && draftOf(id).draftGoal !== undefined) { patchDraft(id, { draftGoal: undefined }); scheduleLocal() }
    if (state.currentSessionId === id) { chosen.set(session.device, { ...choice }); reconcileModel(session.device) }
    if (session.pending) return true
    const token = {}, model = providers.find(p => p.name === choice.providerName)?.models.find(m => m.id === choice.model)
    const effort = supportedEffort(model, session.reasoningEffort), captured = { ...choice, ...(effort ? { reasoningEffort: effort } : {}) }
    pendingModels.set(id, token)
    const write = enqueueHostWrite(id, () => service.selectModel(id, captured))
    try {
      await write
      const host = hostById.get(id)
      if (!lifetime.disposed && host) hostById.set(id, { ...host, model: captured })
      return !lifetime.disposed
    } catch (error) {
      if (!lifetime.disposed && pendingModels.get(id) === token) {
        // 授权在写入途中失效、或任务已开始而拒绝切换时，不能继续展示或使用被拒绝的来源。
        // 只回退到宿主真正确认过的同一会话选择，尚无确认时留空，旧失败不能覆盖后一次点击。
        const previous = hostById.get(id)?.model ?? NO_MODEL
        updateSession(id, { selectedProviderName: previous.providerName, selectedModel: previous.model })
        if (store.getState().currentSessionId === id) { chosen.set(session.device, previous); reconcileModel(session.device) }
      }
      if (!lifetime.disposed) logger.warn('[react:workspace] model selection failed', { sessionId: id, choice: captured, error })
      throw error
    }
    finally {
      if (pendingModels.get(id) === token) pendingModels.delete(id)
      dequeueHostWrite(id, write)
    }
  }

  /**
   * 会话记着的托管模型已失效、此刻按账号默认模型显示时，把显示的这一个写成会话的选择，返回能不能接着用这个会话跑模型。
   * 新一轮的发送自己带着模型；压缩、恢复 Goal、运行中追加、恢复子 Agent 这些请求不带，宿主用的是会话记着的那个，要在请求之前先写。
   * 只在用户真的发起时调用：光是打开看看不写，切回原组织时原来的选择还在。
   */
  async function commitModel(id: string) {
    const state = store.getState(), session = state.sessions.get(id), choice = sessionSelectionOf(state, id)
    if (!session || !choice.model) return false
    const recorded = session.selectedProviderName !== undefined || session.selectedModel !== undefined
    if (!recorded || (session.selectedProviderName === choice.providerName && session.selectedModel === choice.model)) return true
    return selectModel(id, choice)
  }

  return {
    store, visibleIds, selectSession, flushLocal, markRead, markUnread,
    onSessionsRemoved(listener: (ids: readonly string[]) => void) {
      removedListeners.add(listener)
      return () => { removedListeners.delete(listener) }
    },
    async mergeImported(states: Readonly<Record<string, unknown>>, projectIds: readonly string[]) {
      if (lifetime.disposed || !store.getState().ready) return
      const [savedSessions, savedProjects] = await Promise.all([persistence.get<unknown>('session:imported-local-state', []), persistence.get<unknown>('project:imported-pinned-ids', [])])
      if (lifetime.disposed) return
      const merged = new Set<string>(Array.isArray(savedSessions) ? savedSessions.filter(id => typeof id === 'string') : []), mergedProjects = new Set<string>(Array.isArray(savedProjects) ? savedProjects.filter(id => typeof id === 'string') : [])
      const fresh = Object.keys(states).filter(id => !merged.has(id)), sessions = store.getState().sessions, drafts: [string, SessionDraft][] = []
      for (const id of fresh) {
        const imported = importedLocalState(states[id])
        if (!imported) continue
        // 导入的只有草稿与输入历史：已在目录里的会话并进它的草稿，还没出现的并进偏好里那一份。
        if (sessions.has(id)) { const draft = { ...draftOf(id) }; fillLocalState(draft, imported); drafts.push([id, draft]) }
        else { const local = { ...(savedStates[id] as SessionLocalState ?? {}) }; fillLocalState(local, imported); savedStates[id] = local }
      }
      writeDrafts(drafts); localDirty = true
      // 旧版的未读交给宿主记（同偏好里的旧字段）
      for (const id of fresh) if (legacyUnread(states[id]) && sessions.get(id)?.device === undefined) markUnread(id)
      await flushLocal()
      if (lifetime.disposed) return
      // 先落本机状态再落记号，失败重跑只填空字段；用户之后清空的草稿不会被下一轮导入复活。
      await persist(() => persistence.set('session:imported-local-state', [...merged, ...fresh]))
      if (lifetime.disposed) return
      const newProjects = projectIds.filter(id => !mergedProjects.has(id))
      pinnedIds = [...new Set([...pinnedIds, ...newProjects])]; applyProjects()
      await persist(() => persistence.set('project:pinned-ids', [...pinnedIds]))
      if (!lifetime.disposed) await persist(() => persistence.set('project:imported-pinned-ids', [...mergedProjects, ...newProjects]))
    },
    newChat(projectId: string | null = null, device?: string) { return newChat(projectId, false, device) },
    /**
     * 建或复用一份首页之外的待发新对话（见 {@link detachedDrafts}），返回它的 id，不切换首页当前会话。
     * 复用时原样返回（项目、模型、草稿都不动），用户改到一半离开再回来不会丢；新建时不预选项目、在本机。
     */
    detachedChat() {
      const state = store.getState()
      if (lifetime.disposed || !state.ready) return null
      const existing = [...detachedDrafts].map(id => state.sessions.get(id)).find(s => s?.pending)
      if (existing) return existing.id
      const { selection } = modelsOn(state, undefined)
      const session: Session = {
        id: `session-${crypto.randomUUID()}`, title: t('session.newChat'), updatedAt: Date.now(), pending: true, projectId: null,
        selectedProviderName: selection.providerName || undefined, selectedModel: selection.model || undefined,
        webSearchEnabled: state.defaultWebSearch, permissionMode: state.defaultPermission,
        dataSourceSelections: state.defaultDataSelections.length ? structuredClone([...state.defaultDataSelections]) : undefined,
      }
      detachedDrafts.add(session.id)
      store.setState({ sessions: new Map(state.sessions).set(session.id, session), sessionIds: [session.id, ...state.sessionIds] })
      return session.id
    },
    /** 是否首页之外的待发新对话：只在本机，不给选设备。 */
    isDetachedChat(id: string) { return detachedDrafts.has(id) },
    adoptCreatedChat(session: Session) {
      // 宿主已建好；目录推送可能还没到。不借用首页的 pending 草稿或选中位置。
      if (lifetime.disposed) return false
      store.setState(state => ({
        sessions: new Map(state.sessions).set(session.id, { ...state.sessions.get(session.id), ...session }),
        sessionIds: state.sessionIds.includes(session.id) ? state.sessionIds : [session.id, ...state.sessionIds],
      }))
      return true
    },
    blockProject(id: string) {
      if (lifetime.disposed || store.getState().blockedProjects.has(id)) return null
      store.setState({ blockedProjects: new Set(store.getState().blockedProjects).add(id) })
      let released = false
      return () => { if (released) return; released = true; const blockedProjects = new Set(store.getState().blockedProjects); blockedProjects.delete(id); store.setState({ blockedProjects }) }
    },
    setPendingProject(id: string, projectId: string | null) {
      const draft = movableDraft(id), project = projectId === null ? null : store.getState().projects.find(p => p.id === projectId)
      if (!draft || project === undefined || (project && (store.getState().blockedProjects.has(project.id) || (project.device !== undefined && detachedDrafts.has(id))))) return false
      // 换到项目时跟着项目的设备；换成无项目时留在原来的设备上
      placeDraft(draft, projectId, project ? project.device : draft.device)
      return true
    },
    /**
     * 把草稿换到另一台设备（`undefined` 是本机）。原来的项目不在那台设备上，换过去就不再归它；已写的内容不动。
     * 首页之外的待发新对话只在本机（见 {@link detachedDrafts}），不能换。
     */
    setPendingDevice(id: string, device: string | undefined) {
      const draft = movableDraft(id)
      if (!draft || detachedDrafts.has(id)) return false
      if (draft.device !== device) placeDraft(draft, null, device)
      return true
    },
    async setProjectPinned(id: string, pinned: boolean) {
      if (lifetime.disposed || !store.getState().hydrated || !hostProjects.some(p => p.id === id)) return false
      const key = pinnedProjectKey(id)
      const orderWrite = pinned ? promotePinnedKey(key) : removePinnedKey(key)
      pinnedIds = pinned ? [...new Set([id, ...pinnedIds])] : pinnedIds.filter(value => value !== id)
      applyProjects()
      const snapshot = [...pinnedIds]
      await persist(() => persistence.set('project:pinned-ids', snapshot))
      if (orderWrite) await orderWrite
      return !lifetime.disposed
    },
    /** 在置顶区拖拽重排（支持置顶对话与置顶项目混排）；保留暂不可见远程项的顺序。 */
    reorderPinned(visibleKeys: readonly PinnedItemKey[], activeKey: PinnedItemKey, overKey: PinnedItemKey) {
      if (lifetime.disposed || !store.getState().hydrated) return false
      const next = reorderPinnedOrder(store.getState().pinnedOrder, visibleKeys, activeKey, overKey)
      if (!setPinnedOrder(next)) return false
      // 同步更新置顶项目偏好数组顺序，使 project:pinned-ids 与混排顺序保持一致。
      const projectOrder = next
        .filter((key): key is `project:${string}` => key.startsWith('project:'))
        .map(key => key.slice('project:'.length))
      if (projectOrder.length > 1) {
        const currentSet = new Set(pinnedIds)
        const reordered = projectOrder.filter(id => currentSet.has(id))
        const rest = pinnedIds.filter(id => !reordered.includes(id))
        const nextPinnedIds = [...reordered, ...rest]
        if (!sameStringArray(pinnedIds, nextPinnedIds)) {
          pinnedIds = nextPinnedIds
          applyProjects()
          void persist(() => persistence.set('project:pinned-ids', [...pinnedIds])).catch(() => {})
        }
      }
      return true
    },
    /** 乐观调整项目在所属设备上的顺序，返回并发安全的回滚函数；顺序未变时返回 null。 */
    moveProject(projectId: string, beforeProjectId: string | null): (() => void) | null {
      if (lifetime.disposed) return null
      const previous = hostProjects
      const next = moveProjectWithinDevice(previous, projectId, beforeProjectId)
      if (next.length === previous.length && next.every((p, index) => p.id === previous[index]!.id)) return null
      hostProjects = next
      applyProjects()
      return () => {
        // 仅当期间没有到达新的宿主项目目录快照时才回滚，避免用旧顺序覆盖最新快照。
        if (lifetime.disposed || hostProjects !== next) return
        hostProjects = previous
        applyProjects()
      }
    },
    acceptProject(project: ProjectCatalog['projects'][number]) {
      if (lifetime.disposed) return
      // 本机置顶不能混入宿主目录，否则改名后取消置顶会被旧值重新带回。
      const { pinned: _pinned, ...hostProject } = project as Project
      hostProjects = hostProjects.some(p => p.id === project.id) ? hostProjects.map(p => p.id === project.id ? hostProject : p) : [hostProject, ...hostProjects]
      applyProjects()
    },
    forgetProject(id: string) {
      if (lifetime.disposed) return
      hostProjects = hostProjects.filter(p => p.id !== id); pinnedIds = pinnedIds.filter(value => value !== id); applyProjects()
      void removePinnedKey(pinnedProjectKey(id))?.catch(() => {})
      let currentPendingChanged = false
      for (const session of store.getState().sessions.values()) {
        if (session.projectId === id) {
          if (session.pending && store.getState().currentSessionId === session.id) currentPendingChanged = true
          updateSession(session.id, { projectId: null, ...(session.pending ? { worktreePlan: undefined } : {}) })
        }
      }
      if (currentPendingChanged) void persistCurrent().catch(() => {})
      void persist(() => persistence.set('project:pinned-ids', [...pinnedIds])).catch(() => {})
    },
    canTransferLocalState,
    transferLocalState(oldId: string, newId: string) {
      if (!canTransferLocalState(oldId, newId)) return false
      const state = store.getState(), source = state.sessions.get(oldId)!, target = state.sessions.get(newId)!
      const from = structuredClone(composeLocalState(source, draftOf(oldId))), to = composeLocalState(target, draftOf(newId))
      moveLocalState(from, to)
      const left = splitLocalState(from), moved = splitLocalState(to)
      writeDrafts([[oldId, left.draft], [newId, moved.draft]])
      // 绑定的移出和移入一次发布，旧会话归档不能再把接手方的工作树删掉。
      store.setState({ sessions: new Map(state.sessions).set(oldId, { ...source, ...left.session }).set(newId, { ...target, ...moved.session }) })
      scheduleLocal()
      return true
    },
    /** 会话事务同步占用；发送与元数据操作在首次 await 前互斥，不阻塞其他会话。 */
    acquireOperation(id: string) {
      if (lifetime.disposed || !store.getState().ready || !store.getState().sessions.has(id) || store.getState().operatingSessionIds.has(id)) return null
      let released = false
      const release = () => {
        if (released || lifetime.disposed) return
        released = true
        operations.delete(id)
        store.setState(state => { const ids = new Set(state.operatingSessionIds); ids.delete(id); return { operatingSessionIds: ids } })
      }
      operations.set(id, release)
      store.setState(state => ({ operatingSessionIds: new Set(state.operatingSessionIds).add(id) }))
      return release
    },
    ownsOperation(id: string, release: () => void) { return !lifetime.disposed && operations.get(id) === release },
    /** 标记会话正在设置工作树，返回结束标记的函数；输入框占位、发送按钮与交接入口据此显示等待态。 */
    beginWorktreeSetup(id: string) {
      store.setState(state => ({ settingUpWorktreeIds: new Set(state.settingUpWorktreeIds).add(id) }))
      return () => { if (!lifetime.disposed) store.setState(state => { const ids = new Set(state.settingUpWorktreeIds); ids.delete(id); return { settingUpWorktreeIds: ids } }) }
    },
    isReleasedSideChat(id: string) { return releasedSideChats.has(id) },
    releaseSideChat(id: string) {
      if (lifetime.disposed) return
      releasedSideChats.add(id)
      const state = store.getState()
      if (state.sessions.get(id)?.ephemeralKind !== 'sideChat') return
      const sessions = new Map(state.sessions); sessions.delete(id); hostById.delete(id)
      // 关闭立即撤掉本机资格；归档回包前的旧目录不能把关闭的侧聊再放回来。
      store.setState({ sessions, sideChatIds: state.sideChatIds.filter(value => value !== id) })
    },
    waitForSession(id: string, signal: AbortSignal) {
      if (store.getState().sessions.has(id)) return Promise.resolve(true)
      return new Promise<boolean>(resolve => {
        const finish = (found: boolean) => { clearTimeout(timer); unsubscribe(); signal.removeEventListener('abort', cancel); lifetime.signal.removeEventListener('abort', cancel); resolve(found) }
        const cancel = () => finish(false)
        const unsubscribe = store.subscribe(state => { if (state.sessions.has(id)) finish(true) })
        const timer = setTimeout(() => finish(false), 10_000)
        signal.addEventListener('abort', cancel, { once: true }); lifetime.signal.addEventListener('abort', cancel, { once: true })
        if (signal.aborted || lifetime.disposed) cancel()
      })
    },
    applyMetadata(id: string, patch: Pick<Partial<Session>, 'title' | 'pinned' | 'archived'>) {
      if (lifetime.disposed) return
      updateSession(id, patch)
      if (patch.pinned === true) void promotePinnedKey(pinnedSessionKey(id))?.catch(() => {})
      else if (Object.prototype.hasOwnProperty.call(patch, 'pinned') && !patch.pinned) void removePinnedKey(pinnedSessionKey(id))?.catch(() => {})
      // 宿主推送可能晚于调用返回；仅在目标此刻仍为当前会话时迁到同项目草稿。
      const session = store.getState().sessions.get(id)
      // 批量归档的发送门禁不能挡住界面自动离开已归档会话；新草稿仍受项目发送门禁约束。
      if (session?.archived && store.getState().currentSessionId === id) newChat(existingProjectId(session.projectId), true)
    },
    /** 永久删除会话后立即从前端工作区移除其会话对象、草稿、消息、滚动位置与置顶顺序，并在当前打开时迁走焦点。 */
    removeSession(id: string) {
      if (lifetime.disposed) return
      const state = store.getState(), session = state.sessions.get(id)
      if (!session) return
      const sessions = new Map(state.sessions)
      sessions.delete(id)
      hostById.delete(id)
      if (Object.prototype.hasOwnProperty.call(savedStates, id)) delete savedStates[id]
      const sessionIds = state.sessionIds.filter(value => value !== id)
      const sideChatIds = state.sideChatIds.filter(value => value !== id)
      const isCurrent = state.currentSessionId === id
      const isPreview = state.previewArchivedId === id
      store.setState({
        sessions,
        sessionIds,
        sideChatIds,
        ...(isCurrent ? { currentSessionId: null, previewArchivedId: null } : isPreview ? { previewArchivedId: null } : {}),
      })
      void removePinnedKey(pinnedSessionKey(id))?.catch(() => {})
      scheduleLocal()
      notifyRemoved([id])
      if (isCurrent) {
        const projectId = existingProjectId(session.projectId)
        if (!newChat(projectId, true)) {
          const fallback = visibleIds()[0]
          if (fallback) selectSession(fallback)
          else newChat(null, true)
        }
      }
    },
    hostWritesSettled,
    async promote(id: string) {
      const session = store.getState().sessions.get(id)
      if (lifetime.disposed || !session) return false
      if (!session.pending && !unconfirmedCreations.has(id)) { await hostWritesSettled(id); return true }
      unconfirmedCreations.add(id)
      detachedDrafts.delete(id)
      updateSession(id, { pending: false })
      scheduleLocal()
      const setup = Promise.resolve().then(async () => {
        await service.create(id, session.projectId, session.device, session.device === undefined ? session.agentPreset : undefined)
        if (lifetime.disposed) return
        const model = sessionSelectionOf(store.getState(), id)
        const provider = modelsOn(store.getState(), session.device, id).models.providers.find(p => p.name === model.providerName)
        // 只建会话（如执行命令）不要求有模型；目录撤下后也不能把空选择交给宿主猜测默认路由。
        if (model.model) await service.selectModel(id, { ...model, reasoningEffort: supportedEffort(provider?.models.find(m => m.id === model.model), session.reasoningEffort) })
        // 远程设备只放开了对话要用的方法：权限预设随第一条消息的设置给出，联网搜索与数据源在远程会话里收起
        if (session.device !== undefined) return
        const permissionMode = modelPermission(provider, session.permissionMode)
        await service.setPermissionMode(id, permissionMode)
        const currentHost = hostById.get(id)
        if (currentHost) hostById.set(id, { ...currentHost, permissionMode })
        await service.setWebSearchEnabled(id, session.webSearchEnabled !== false)
        await service.setDataSourceSelections(id, session.dataSourceSelections ?? [])
      })
      hostWrites.set(id, setup)
      try {
        await setup
        unconfirmedCreations.delete(id)
        if (hostWrites.get(id) === setup) hostWrites.delete(id)
        await hostWritesSettled(id)
        return !lifetime.disposed
      }
      finally { if (hostWrites.get(id) === setup) hostWrites.delete(id); await flushLocal(); await persistCurrent() }
    },
    setWorktreePlan(id: string, plan: Session['worktreePlan']) { if (!lifetime.disposed) updateSession(id, { worktreePlan: structuredClone(plan) }) },
    bindWorktree(id: string, worktree: Session['worktree']) {
      if (lifetime.disposed) return
      updateSession(id, { worktree: structuredClone(worktree), ...(worktree?.cwd ? { cwd: worktree.cwd } : {}), worktreePlan: undefined })
      scheduleLocal()
    },
    setQueueMode(enabled: boolean) {
      if (lifetime.disposed) return
      store.setState({ queueModeEnabled: enabled })
      void persist(() => persistence.set('chat:message-queues', { version: 6, queueModeEnabled: enabled })).catch(() => {})
    },
    getSession(id: string | null | undefined) { return id ? store.getState().sessions.get(id) ?? null : null },
    /**
     * 会话在宿主侧实际生效的三档权限。宿主目录给 `null`（`workspace-write` 或自定义组合）时，工具栏保留本机显示值，
     * 但自动放行审批不能把保留的 `'full'` 当成宿主真的处于完全访问。
     */
    effectivePermissionMode(id: string | null | undefined): PermissionMode | undefined {
      if (!id) return undefined
      const session = store.getState().sessions.get(id)
      if (session?.pending || unconfirmedCreations.has(id) || pendingSettings.has(`${id}:permissionMode`)) return session?.permissionMode
      if (hostById.has(id)) return hostById.get(id)!.permissionMode ?? undefined
      return session?.permissionMode
    },
    /** 各会话的消息：组件订阅 `messages.store`，其余代码用 `messages.get(id)` 取最新值。 */
    messages: sessionMessages,
    /**
     * 消息编排必须交回新数组；只替换目标会话，其他会话与未变化的消息保持引用。
     * `batch` 用于流式增量：写入立即生效，界面每帧最多更新一次。
     */
    updateMessages(id: string, update: (messages: readonly Message[]) => readonly Message[], batch = false) {
      if (lifetime.disposed || !store.getState().sessions.has(id)) return
      const current = sessionMessages.get(id), next = update(current)
      if (next !== current) sessionMessages.set(id, next, batch)
    },
    hydrate(): Promise<void> {
      if (hydration || lifetime.disposed) return hydration ?? Promise.resolve()
      hydration = Promise.all([
        persistence.get<unknown>(SESSION_LOCAL_STATE_KEY, {}), persistence.get<unknown>(CURRENT_KEY, null),
        persistence.get<unknown>('project:pinned-ids', []), persistence.get<unknown>('session:reasoning-effort', null),
        persistence.get<unknown>('session:permission-mode', null), persistence.get<unknown>('session:data-source-selections', []),
        persistence.get<unknown>('chat:show-reasoning', false), persistence.get<unknown>('chat:message-queues', null),
        persistence.get<unknown>(WEB_SEARCH_DEFAULT_KEY, true), persistence.get<unknown>(PINNED_ORDER_KEY, []),
      ]).then(([local, current, pinned, effort, permission, data, reasoning, queue, webSearch, pinnedOrder]) => {
        if (lifetime.disposed) return
        savedStates = typeof local === 'object' && local !== null && !Array.isArray(local) ? structuredClone(local) as Record<string, unknown> : {}
        legacyUnreadIds = new Set(Object.keys(savedStates).filter(id => legacyUnread(savedStates[id])))
        savedCurrent = parseSavedCurrent(current)
        pinnedIds = Array.isArray(pinned) ? pinned.filter((id): id is string => typeof id === 'string') : []
        store.setState({ hydrated: true, pinnedOrder: sanitizePinnedOrder(pinnedOrder), defaultEffort: isReasoningEffort(effort) ? effort : 'medium',
          defaultPermission: isPermissionMode(permission) ? permission : 'autoReview', defaultWebSearch: webSearch !== false, defaultDataSelections: Array.isArray(data) ? structuredClone(data) : [],
          showReasoning: reasoning === true, queueModeEnabled: restoreQueueModeEnabled(queue) })
        applyProjects()
      })
      return hydration
    },
    applyProjects(catalog: ProjectCatalog) {
      if (lifetime.disposed || !catalog.ready) return
      projectsReceived = true
      hostProjects = catalog.projects
      applyProjects()
    },
    applyModels(catalog: ModelCatalogView) {
      if (lifetime.disposed) return
      // 宿主先到、界面插件被撤销或上一代目录尚未更新时，不展示或发送订阅模型。
      const subscriptions = getSubscriptionProviders()
      const providers = catalog.providers.filter(provider => !provider.subscription || subscriptions.some(item => item.provider === provider.name && subscriptionAvailable(item)))
      const models = { ...catalog, providers }
      if (!same(models, store.getState().models)) store.setState({ models: structuredClone(models), selection: defaultSelection(models, chosen.get(undefined)) })
    },
    /** 一台远程设备的模型目录到了或变了；`null` 是设备撤掉了。 */
    applyDeviceModels(device: string, models: ModelCatalogView | null) {
      if (lifetime.disposed) return
      const state = store.getState(), current = state.deviceModels.get(device)
      if (models === null) {
        chosen.delete(device)
        if (current) { const deviceModels = new Map(state.deviceModels); deviceModels.delete(device); store.setState({ deviceModels }) }
        return
      }
      const remote = withoutSubscriptions(models)
      if (!current || !same(remote, current.models)) store.setState({ deviceModels: new Map(state.deviceModels).set(device, { models: structuredClone(remote), selection: defaultSelection(remote, chosen.get(device)) }) })
    },
    /**
     * 哪些路由算账号托管取决于已注册的扩展。扩展晚于模型目录注册、撤销或换代时目录没变，要主动按新的判定重算新对话的默认模型；
     * 各会话生效的选择由订阅者现算、不存在 store 里，另发一次通知让它们重读。
     */
    refreshManagedRoutes() {
      if (lifetime.disposed) return
      reconcileModel(undefined)
      for (const device of store.getState().deviceModels.keys()) reconcileModel(device)
      store.setState({})
    },
    applyCatalog(catalog: SessionCatalog) {
      const state = store.getState()
      if (lifetime.disposed || !state.hydrated || !catalog.ready) return
      let sessions: Map<string, Session> | undefined
      let sessionIds: string[] | undefined
      const sessionIdSet = new Set(state.sessionIds)
      const restored = new Map<string, SessionDraft>()
      // 仅记录运行期发生的置顶状态切换（不含冷启动首帧），用于同步置顶混排顺序。
      const pinnedTransitions: [string, boolean][] = []
      for (const host of catalog.sessions) {
        if (!sessionIdSet.has(host.id)) {
          sessionIdSet.add(host.id)
          sessionIds ??= [...state.sessionIds]
          sessionIds.push(host.id)
        }
        const prevHost = hostById.get(host.id)
        if (prevHost !== undefined && !!prevHost.pinned !== !!host.pinned) {
          pinnedTransitions.push([host.id, !!host.pinned])
        }
        const prev = (sessions ?? state.sessions).get(host.id)
        const next = fromHost(host, prev, false, restored)
        if (next !== prev) {
          sessions ??= new Map(state.sessions)
          sessions.set(host.id, next)
        }
      }
      const sideChatIds = catalog.sideChats.map(host => host.id).filter(id => !releasedSideChats.has(id))
      const sideChatIdSet = new Set(sideChatIds)
      for (const host of catalog.sideChats) {
        if (releasedSideChats.has(host.id)) continue
        const prev = (sessions ?? state.sessions).get(host.id)
        const next = fromHost(host, prev, true, restored)
        if (next !== prev) {
          sessions ??= new Map(state.sessions)
          sessions.set(host.id, next)
        }
      }
      // 还原的草稿先于会话发布：输入框第一次渲染这个会话时就能读到它。
      if (restored.size) writeDrafts(restored)
      for (const id of state.sideChatIds) if (!sideChatIdSet.has(id) && !sessionIdSet.has(id)) {
        sessions ??= new Map(state.sessions)
        sessions.delete(id); hostById.delete(id)
      }
      // 移除的远程设备与宿主目录中明确永久删除的会话（removedSessionIds）：连同本机状态一起清理。
      // 只是断开的远程设备仍在 catalog.devices 里，会话留着最后一份快照；未发送草稿（pending）与创建中会话不误删。
      const covered = catalog.devices ? new Set(catalog.devices) : null
      const explicitlyRemoved = catalog.removedSessionIds?.length ? new Set(catalog.removedSessionIds) : null
      let currentRemoved = false, forgotLocal = false
      const removedIds = new Set<string>()
      const removedPinnedIds: string[] = []
      if (covered !== null || explicitlyRemoved !== null) {
        for (const [id, session] of sessions ?? state.sessions) {
          if (session.ephemeralKind === 'sideChat') continue
          const deviceRemoved = covered !== null && session.device !== undefined && !covered.has(session.device)
          const hostDeleted = explicitlyRemoved !== null && explicitlyRemoved.has(id) && !session.pending && !unconfirmedCreations.has(id)
          if (!deviceRemoved && !hostDeleted) continue
          sessions ??= new Map(state.sessions)
          sessions.delete(id); hostById.delete(id)
          removedIds.add(id)
          if (session.pinned) removedPinnedIds.push(id)
          sessionIds ??= [...state.sessionIds]
          const index = sessionIds.indexOf(id)
          if (index !== -1) sessionIds.splice(index, 1)
          if (Object.prototype.hasOwnProperty.call(savedStates, id)) { delete savedStates[id]; forgotLocal = true }
          if (state.currentSessionId === id) currentRemoved = true
        }
      }
      const sideChatsChanged = !sameStringArray(sideChatIds, state.sideChatIds)
      if (sessions || sessionIds || !state.ready || sideChatsChanged || currentRemoved) store.setState({
        ready: true, ...(sessions ? { sessions } : {}),
        ...(sessionIds ? { sessionIds } : {}), ...(sideChatsChanged ? { sideChatIds } : {}),
        // 正开着的会话被删掉时交给下面「没有当前会话」的分支，切到列表里的第一条
        ...(currentRemoved ? { currentSessionId: null, previewArchivedId: null } : {}),
      })
      for (const id of removedPinnedIds) void removePinnedKey(pinnedSessionKey(id))?.catch(() => {})
      if (removedIds.size) notifyRemoved([...removedIds])
      for (const [id, pinned] of pinnedTransitions) {
        if (pinned) void promotePinnedKey(pinnedSessionKey(id))?.catch(() => {})
        else void removePinnedKey(pinnedSessionKey(id))?.catch(() => {})
      }
      if (forgotLocal) scheduleLocal()
      const current = store.getState().currentSessionId
      const archived = current ? store.getState().sessions.get(current) : undefined
      if (!archived?.archived && store.getState().previewArchivedId) store.setState({ previewArchivedId: null })
      const preview = archived?.archived && store.getState().previewArchivedId === current
      if (state.ready && archived?.archived && !preview) {
        newChat(existingProjectId(archived.projectId), true)
      } else if (!current || (archived?.archived && !preview)) {
        if (!state.ready && savedCurrent?.kind === 'new') {
          const savedProjectId = savedCurrent.projectId
          const savedProject = savedProjectId ? store.getState().projects.find(p => p.id === savedProjectId) : undefined
          const projectId = savedProject && (savedProject.device === undefined || !catalog.devices || catalog.devices.includes(savedProject.device)) ? savedProject.id : null
          newChat(projectId, true)
        } else {
          const initial = !state.ready && savedCurrent?.kind === 'session' && visibleIds().includes(savedCurrent.id) ? savedCurrent.id : visibleIds()[0]
          if (initial) selectSession(initial)
          else newChat(null)
        }
      }
      // 正看着的会话一轮结束：它已经被看到了，标已读（用户手动标的未读留着）
      const viewing = store.getState().currentSessionId, viewed = viewing ? store.getState().sessions.get(viewing) : undefined
      if (viewing && viewed && !viewed.archived && !viewed.readState?.markedUnread) markRead(viewing)
      migrateLegacyUnread()
    },
    previewArchivedSession(id: string) { return selectSession(id, true) },
    selectProject(id: string | null) {
      if (lifetime.disposed || !store.getState().ready || (id !== null && !store.getState().projects.some(p => p.id === id))) return false
      projectChosen = true
      store.setState({ currentProjectId: id })
      return true
    },
    /** 各会话输入框的草稿：组件订阅 `drafts.store`，其余代码用 `drafts.get(id)` 取。写入走 {@link updateLocal}。 */
    drafts: { store: draftStore, get: draftOf },
    /** 会话上次主动上滚时的临时阅读位置（仅内存）；没有记录时为 undefined（贴底）。 */
    scrollPosition(id: string) { return scrollPositions.get(id) },
    /** 记下或清除会话的临时阅读位置：不发布状态、不唤醒订阅者、不落盘。 */
    setScrollPosition(id: string, position: SavedScrollPosition | undefined) {
      if (lifetime.disposed || !store.getState().ready || !store.getState().sessions.has(id)) return
      if (position === undefined) {
        scrollPositions.delete(id)
        return
      }
      if (!Number.isFinite(position.top) || position.top < 0) return
      scrollPositions.set(id, position)
    },
    updateLocal(id: string, patch: SessionLocalState) {
      if (lifetime.disposed || !store.getState().ready || !store.getState().sessions.has(id)) return false
      // 只接受已登记的本机字段并深拷贝；调用方持有的附件/引用数组不能在之后改写已发布快照。
      // 水合忽略 undefined，但编辑补丁必须能显式删除 Goal 等可选字段。草稿进草稿 store，worktree 两项改会话对象。
      const draft: SessionDraft = {}, fields: Partial<Session> = {}
      for (const field of SESSION_LOCAL_FIELDS) if (Object.prototype.hasOwnProperty.call(patch, field)) Object.assign(DRAFT_FIELDS.has(field) ? draft : fields, { [field]: structuredClone(patch[field]) })
      if (Object.keys(draft).length) patchDraft(id, draft)
      if (Object.keys(fields).length) updateSession(id, fields)
      scheduleLocal()
      return true
    },
    selectModel,
    commitModel,
    async selectEffort(id: string, effort: ActiveChatReasoningEffort) {
      const state = store.getState(), session = state.sessions.get(id)
      if (lifetime.disposed || !state.ready || !session || !isReasoningEffort(effort)) return false
      updateSession(id, { reasoningEffort: effort })
      store.setState({ defaultEffort: effort })
      void persist(() => persistence.set('session:reasoning-effort', effort)).catch(() => {})
      return selectModel(id, sessionSelectionOf(state, id))
    },
    async rememberPermission(mode: PermissionMode) {
      if (lifetime.disposed || !store.getState().ready || !isPermissionMode(mode)) throw new Error('permission_preference_unavailable')
      store.setState({ defaultPermission: mode })
      await persist(() => persistence.set('session:permission-mode', mode))
    },
    async setPermission(id: string, mode: PermissionMode) {
      const state = store.getState(), session = state.sessions.get(id)
      if (lifetime.disposed || !state.ready || !session || !isPermissionMode(mode)) return false
      const provider = modelsOn(state, session.device, id).models.providers.find(item => item.name === session.selectedProviderName)
      if (modelPermission(provider, mode) !== mode) return false
      store.setState({ defaultPermission: mode })
      void persist(() => persistence.set('session:permission-mode', mode)).catch(() => {})
      return writeSetting(id, 'permissionMode', mode, () => service.setPermissionMode(id, mode))
    },
    /**
     * 设置页的「新对话默认开启联网搜索」：显式的偏好，输入框里切换某个对话的开关不改它。还没发出的新对话草稿（只有一份）
     * 也跟着换：它还不是一个对话，点「新对话」时复用的就是它，不跟着换的话改了设置看不到效果。
     */
    async setDefaultWebSearch(enabled: boolean) {
      if (lifetime.disposed || !store.getState().hydrated) throw new Error('web_search_preference_unavailable')
      store.setState({ defaultWebSearch: enabled })
      for (const session of store.getState().sessions.values()) if (session.pending) updateSession(session.id, { webSearchEnabled: enabled })
      await persist(() => persistence.set(WEB_SEARCH_DEFAULT_KEY, enabled))
    },
    /** 新对话选 Agent 预设（只有还没建的能选，建立时随会话交给宿主）；`undefined` 是用默认预设。 */
    setAgentPreset(id: string, agentPreset: string | undefined) {
      const session = store.getState().sessions.get(id)
      if (lifetime.disposed || !session?.pending) return false
      updateSession(id, { agentPreset })
      return true
    },
    setWebSearch(id: string, enabled: boolean) {
      return writeSetting(id, 'webSearchEnabled', enabled, () => service.setWebSearchEnabled(id, enabled))
    },
    async setDataSelections(id: string, selections: DataSourceSelection[]) {
      if (lifetime.disposed || !store.getState().ready || !store.getState().sessions.has(id)) return false
      const captured = structuredClone(selections)
      store.setState({ defaultDataSelections: captured })
      void persist(() => persistence.set('session:data-source-selections', captured)).catch(() => {})
      return writeSetting(id, 'dataSourceSelections', captured.length ? captured : undefined, () => service.setDataSourceSelections(id, captured))
    },
    /** 一次性迁移用：若默认数据源尚未勾选 `sourceId`，追加它并同步尚未发出的新对话草稿，不影响已有会话与其他勾选。 */
    async ensureDefaultDataSelection(sourceId: string) {
      if (lifetime.disposed || !store.getState().hydrated) return false
      const current = store.getState().defaultDataSelections
      if (current.some(selection => selection.sourceId === sourceId)) return false
      const next: DataSourceSelection[] = [...structuredClone([...current]), { sourceId }]
      store.setState({ defaultDataSelections: next })
      for (const session of store.getState().sessions.values()) {
        if (!session.pending) continue
        if (session.dataSourceSelections?.some(selection => selection.sourceId === sourceId)) continue
        const sessionNext: DataSourceSelection[] = [
          ...(session.dataSourceSelections ? structuredClone(session.dataSourceSelections) : []),
          { sourceId },
        ]
        updateSession(session.id, { dataSourceSelections: sessionNext })
      }
      await persist(() => persistence.set('session:data-source-selections', next))
      return true
    },
    dispose() {
      if (lifetime.disposed) return
      // 先捕获最终草稿再撤销实例；已排队的最终快照仍需写出，不能被 disposed 守卫跳过。
      void flushLocal().catch(error => logger.warn('[react:workspace] final draft flush failed', error))
      lifetime.dispose(); operations.clear(); releasedSideChats.clear(); removedListeners.clear(); clearTimeout(localTimer); localTimer = undefined
    },
  }
}
export type ReactWorkspace = ReturnType<typeof createWorkspace>

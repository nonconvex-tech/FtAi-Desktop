import type { ActiveChatReasoningEffort, DataSourceSelection, PermissionMode, SessionApp, SessionContextUsage, SessionReadState } from "@/types"
import type { SessionSearchResult } from "@/types/host/session-search"
import type { UnlistenFn } from "@/lib/ipc"

/** 宿主上的一个会话：侧栏与输入框要的元数据，都取自宿主的会话列表、工作区登记与会话投影。 */
export interface HostSession {
  id: string
  /** 宿主生成或用户改过的标题；还没有时为 null。 */
  title: string | null
  /** 当前工作目录：切换过时是切换后的目录，否则是建会话时的目录。远程设备上的会话是那台设备上的路径。 */
  cwd: string | undefined
  /** 所在的远程设备（`server_id`）；本机的会话没有。 */
  device?: string
  /** 所属项目（工作区）；null 表示不属于任何项目。 */
  projectId: string | null
  /** 最近一次用户发送的时间，没有发送过时是创建时间。 */
  updatedAt: number
  archived: boolean
  pinned: boolean
  /** 下一次请求要用的模型；宿主还没有记录时为 null。 */
  model: { providerName: string; model: string; reasoningEffort?: ActiveChatReasoningEffort } | null
  /** 最近选择的权限模式；还没有选过，或选的不是界面提供的三种之一时为 null。 */
  permissionMode: PermissionMode | null
  /** 联网搜索开关（宿主的 `ftaiWebSearch` 投影）；没有设过时为开。 */
  webSearchEnabled: boolean
  /** 数据菜单的勾选（宿主的 `ftaiDataSources` 投影）；没有设过时为空。 */
  dataSourceSelections: DataSourceSelection[]
  contextUsage: SessionContextUsage | null
  /** 建它的外部应用（宿主会话目录的 `app`）；用户自己建的、以及不带这一列的旧宿主上的为 null。 */
  app: SessionApp | null
  /** 会话用的 Agent 预设（建立时定下，之后不变）；旧会话没记、远程设备上的会话没有。 */
  agentPreset?: string | null
  /** 已读状态；宿主不记已读（旧版远程设备）时没有。 */
  readState?: SessionReadState
}

/** 宿主的会话目录。子 agent 会话不在其中。 */
export interface SessionCatalog {
  /** 会话列表、工作区登记与侧聊记录都已到齐；之前的空列表不代表没有会话。 */
  ready: boolean
  /** 侧栏、归档列表与远程控制里的会话（不含侧聊）。 */
  sessions: HostSession[]
  /** 还没归档的侧聊：从主对话分叉出来、绑在右栏侧聊标签上的会话。 */
  sideChats: HostSession[]
  /**
   * 这份目录覆盖的远程设备（serverId）。给出时，界面里属于别的远程设备的会话已经随设备移除，合并时删掉；
   * 不给时（没有远程设备的实现）只增改不删。断开但没移除的设备仍在其中，它的会话留着最后一份快照。
   */
  devices?: readonly string[]
  /** 本次宿主目录快照相较上一次被永久删除的会话 id；合并时从工作区与本机状态中清理。 */
  removedSessionIds?: readonly string[]
}

export interface ModelChoice {
  providerName: string
  model: string
  reasoningEffort?: ActiveChatReasoningEffort
}

/**
 * 宿主上的会话：目录、创建与元数据的变更。对话本身在 chatService 里。
 * 变更都以宿主为准：调用兑现后，结果随会话目录推送回来。
 */
export interface SessionService {
  /** 订阅会话目录；订阅时立即以当前值回调一次，之后每次变化回调一次。 */
  onCatalogChanged(handler: (catalog: SessionCatalog) => void): UnlistenFn
  /**
   * 重新向宿主取一次会话列表。宿主只在会话活起来时推送新增，绕过会话控制器直接写进存储的（导入的旧会话）要靠它才出现；
   * 结果随会话目录推送回来。
   */
  refresh(): Promise<void>
  /**
   * 用界面预先分配的 id 在宿主上建会话：有项目时建在项目里，否则建在宿主的默认目录。`device` 给出时建在那台远程设备上。
   * 宿主上已有这个会话时直接沿用（同一 id 并发调用也只建一次）。
   * `agentPreset` 是新会话的 Agent 预设，不给时用默认的；远程设备上的会话不收。
   */
  create(sessionId: string, projectId: string | null, device?: string, agentPreset?: string): Promise<void>
  /**
   * 按标题与正文搜没归档的会话，本机与连着的远程设备一起搜。每有一处返回就以到目前为止的全部结果回调一次，本机的不等远程的；
   * 远程设备断开、出错或版本太旧时就当没有结果。本机搜不了时同样回调空结果。都返回或 `signal` 中止后兑现，不拒绝。
   */
  search(query: string, onResult: (result: SessionSearchResult) => void, signal: AbortSignal): Promise<void>
  rename(sessionId: string, title: string): Promise<void>
  /** 归档；会话正在运行时先停下它。 */
  archive(sessionId: string): Promise<void>
  unarchive(sessionId: string): Promise<void>
  /** 永久删除会话（含磁盘日志与附属记录）；会话正在运行时先停下它。 */
  delete(sessionId: string): Promise<void>
  pin(sessionId: string): Promise<void>
  unpin(sessionId: string): Promise<void>
  /** 标为已读：宿主把已读时间记成现在、清掉手动标的未读。远程设备上的会话转到那台设备，那台设备上的界面随之同步。 */
  markRead(sessionId: string): Promise<void>
  /** 标为未读，读一次后清掉。 */
  markUnread(sessionId: string): Promise<void>
  /** 选定会话之后请求要用的模型（宿主同时把它存为新会话的默认模型）。 */
  selectModel(sessionId: string, choice: ModelChoice): Promise<void>
  setPermissionMode(sessionId: string, mode: PermissionMode): Promise<void>
  /** 打开或关掉会话的联网搜索，从下一次模型请求起生效。 */
  setWebSearchEnabled(sessionId: string, enabled: boolean): Promise<void>
  /** 改会话的数据源勾选，从下一次模型请求起生效（宿主按设置页的启用状态再过滤一遍）。 */
  setDataSourceSelections(sessionId: string, selections: DataSourceSelection[]): Promise<void>
}

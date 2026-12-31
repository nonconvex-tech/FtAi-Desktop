import type { McpAppToolResult } from "./host/mcp";
import type { DataSourceSelection, FtshareLimitNotice } from "./host/data-sources";
import type { ChatErrorInfo, ChatRetryState } from "../lib/chat-error";
import type { ChatReference } from "../lib/chat-reference";
import type { ReviewComment } from "../lib/review-comment";
import type { StockCardSnapshot } from "./stock-quote";
import type { BrowserPermissionCard, BrowserPermissionGrant } from "./browser-permission";

export type { ChatErrorInfo, ChatRetryState } from "../lib/chat-error";
export type { ChatReference } from "../lib/chat-reference";
export type { ReviewComment, ReviewCommentSide } from "../lib/review-comment";
export type { DataSourceSelection, FtshareAuthMode, FtshareLimitKind, FtshareLimitNotice } from "./host/data-sources";

/**
 * 全局数据模型定义
 *
 * Message 与 AgentStep 是嵌套关系（步骤挂在消息上），便于一次响应式更新整条消息；
 * ReportRef 内联在 Message 里而非外键引用，前端 demo 阶段避免再做异步拉取。
 */

/** 消息角色 */
export type MessageRole = "user" | "assistant" | "system"

/** Agent Loop 单步执行状态 */
export type AgentStepStatus = "pending" | "running" | "completed" | "failed"

/** 单条消息的整体状态（主要用于助手流式消息） */
export type MessageStatus = "sending" | "streaming" | "done" | "error" | "stopped"

/** 对话附件：发送时由宿主读本地文件，图片作为模型的图片输入，普通文件存成只读副本供模型读取。 */
export type ChatAttachmentKind = "file" | "image"

export interface ChatAttachment {
  id: string
  kind: ChatAttachmentKind
  name: string
  /** 用户选择或拖入时的绝对路径；从宿主历史还原的附件不知道原路径，为空。 */
  path: string
  /** 仅用于判重，不会发送给模型。 */
  canonicalPath?: string
  size?: number
  mimeType?: string
  /** 从宿主历史还原的附件在宿主附件库里的位置：图片按它读预览，文件按它找宿主保存的副本。 */
  hostAttachment?: { sessionId: string; attachmentId: string }
  createdAt: number
}

/** 用户显式选择并随下一轮发送的 Skill。 */
export interface ChatSkill {
  /** 以绝对路径作为稳定身份，避免同名的项目级与全局 Skill 相互覆盖。 */
  id: string
  /** Skill 的名字（kebab-case），发送时写成正文前的 `/<name>`。 */
  name: string
  /** 界面展示名，允许使用 Skill interface 中更友好的名称。 */
  displayName: string
  path: string
  scope?: string
  /** 插件 Skill 的稳定来源，用于本地化展示；不会发送给后端。 */
  pluginId?: string
}

/** 一条用户消息的输入：正文与随它发送的附件、引用、行评论与 Skill。 */
export interface ChatUserInput {
  content: string
  attachments: ChatAttachment[]
  references: ChatReference[]
  reviewComments: ReviewComment[]
  skills: ChatSkill[]
}

/** 待办清单的一项：模型每次用 todo_write 写下整份清单。 */
export interface ChatTodo {
  content: string
  status: "pending" | "inProgress" | "completed"
}

/**
 * 会话的 Goal（宿主保存）。宿主空闲且 Goal 进行中时自己一轮一轮地运行，没有用时与预算，只计轮数。
 * 写操作按 id 与修订号比较并交换，过期的修订会被宿主拒绝。
 */
export interface ChatGoal {
  id: string
  revision: number
  objective: string
  phase: "active" | "paused" | "blocked" | "complete"
  /** 受阻的原因（宿主给出的说明）。 */
  blockedReason?: string
  roundsStarted: number
  maxRounds: number
  /**
   * 宿主在为它安排轮次。进行中的 Goal 在宿主重启、恢复会话或出错后不再安排（界面显示「未激活」），
   * 用户继续后才接着运行。
   */
  armed: boolean
}

/** 中断的来源；`autoReviewLimit` 为「替我审批」下自动审批在一轮里拒绝过多，`maxTokens` 为单次回复触及输出上限被截断。 */
export type ChatInterruptionSource = "user" | "backend" | "appRestart" | "streamEnded" | "autoReviewLimit" | "maxTokens"

export interface ChatInterruptionInfo {
  source: ChatInterruptionSource
  occurredAt: number
}

/** 权限模式：用户逐项审批、AI 代审风险操作、完全访问。 */
export type PermissionMode = "request" | "autoReview" | "full"

/** 推理强度档位 */
export type ChatReasoningEffort = "default" | "low" | "medium" | "high" | "xhigh"
export type ActiveChatReasoningEffort = Exclude<ChatReasoningEffort, "default">

/** 会话的上下文占用，由宿主按最近一次模型请求报告的用量估算。 */
export interface SessionContextUsage {
  /** 下一次请求预计占用的 token 数。 */
  activeContextTokens: number
  /** 当前模型的上下文窗口；模型没有声明时为 null。 */
  modelContextWindow: number | null
}

/** 可切换的登录主体（公司）。 */
export interface UserCompany {
  /** 后端把 i64 序列化为字符串，因此这里是 `"0"` 这样的字符串。 */
  id: string
  name: string
  avatar?: string
}

/** 登录用户 */
export interface User {
  id: string
  name: string
  email: string
  avatar?: string
  signature?: string | null
  /**
   * 当前激活公司 id；null 表示个人模式。
   * 后端把 i64 序列化为字符串，因此这里是 `"0"` 这样的字符串。
   */
  activeCompanyId?: string | null
  /** 该用户可切换的全部公司。 */
  availableCompanies?: UserCompany[]
}

/**
 * 项目：一组会话的容器，即宿主登记的工作区（id 是工作区 id）。
 * 会话建在项目目录上才属于该项目，之后不能改换项目（宿主按会话的原始目录认定归属）。
 */
export interface Project {
  id: string
  /** 显示名；宿主要求各项目不重名。 */
  name: string
  createdAt: number
  updatedAt: number
  /** 置顶：整个项目连同其对话移到侧栏「置顶」组下。只影响侧栏怎么摆，存在渲染进程的偏好里。 */
  pinned?: boolean
  /** 所在的远程设备（`server_id`）；本机的项目没有。 */
  device?: string
  /**
   * 项目工作区目录（绝对路径）。归属该项目的会话以此为 cwd（后端读写文件、执行命令的根目录）。
   * 「新建空白项目」在 ~/Projects 下建同名目录，「使用现有文件夹」绑已有目录。
   */
  folderPath: string
}

/** worktree 意向：基准分支（从哪个分支 fork）；稳定目录 ID 仍由后端自动生成。 */
export interface WorktreePlan {
  baseBranch: string
  /** 已有 Local 对话从标题栏移交时由用户确认的任务分支；旧创建入口可省略。 */
  branchName?: string
  /** 基准取自「本地文件状态」（即当前分支）：外部切分支后基准跟随新的当前分支 */
  fromLocalState?: boolean
}

/** 工作树创建失败时持久化的原始首轮请求；重试成功后必须原样继续该任务。 */
export interface WorktreeCreationRequest {
  /** 工作树创建失败再试也不能把代发升级成用户主动发送。 */
  delegated?: boolean
  /** 创建工作树前已经落盘的用户气泡；重试成功后复用它启动 turn，不能重复追加。 */
  userMessageId?: string
  content: string
  reasoningEffort: ChatReasoningEffort
  providerName: string
  model: string
  attachments?: ChatAttachment[]
  references?: ChatReference[]
  /** 工作树创建失败重试时也必须保留本轮待发送的本地审阅评论。 */
  reviewComments?: ReviewComment[]
  skills?: ChatSkill[]
}

/** 创建阶段失败重跑完整创建；复制阶段失败复用已绑定的 worktree，仅重跑复制。 */
export interface WorktreeCreationFailure {
  phase: "create" | "copy"
  plan: WorktreePlan
  projectPath?: string
  /** 完整创建失败时为预分配名称；复制失败时为已经存在的真实分支/目录名。 */
  worktreeName?: string
  /** 各次复制尝试中实际成功的相对路径，最终成功卡按集合去重计数。 */
  copiedPaths?: string[]
  noteMessageId: string
  detail: string
  /** 从发送动作触发创建时保存原任务；标题栏主动绑定没有待续发任务。 */
  request?: WorktreeCreationRequest
}

/** Local 工作区在让出任务分支前的 checkout，返回托管工作树时用于恢复该位置。 */
export type WorktreeDisplacedCheckout =
  | { kind: "branch"; branch: string }
  | { kind: "detached"; head: string }

/** 托管工作树是中枢：只在它与一个 Local 工作区之间交接，Local 之间不直达。 */
export type WorktreeHandoffDirection = "managedToLocal" | "localToManaged"

/** Handoff 无法自动恢复时持久化的结构化现场；后续 UI 按稳定字段展示并提供重试。 */
export interface WorktreeHandoffFailure {
  code: string
  detail: string
  stage?: string
  issue?: {
    code: string
    path: string | null
    paths: string[] | null
    branch: string | null
    operation: string | null
    detail: string | null
  }
  rollback?: {
    attempted: boolean
    succeeded: boolean
    errors: string[]
  }
}

/**
 * 会话侧的 Handoff 写前日志。它必须先于 Git 事务落盘：应用若在 Git 完成与
 * activeWorkspace 更新之间退出，启动恢复可凭 transactionId 找回后端事务事实。
 */
export interface WorktreeHandoffTransaction {
  id: string
  direction: WorktreeHandoffDirection
  sourcePath: string
  targetPath: string
  /** 当前 cwd 映射到目标 worktree 后的路径；不存在相对位置时回退目标根目录。 */
  targetCwd: string
  /** 目标让出任务分支前的 checkout；正向完成后成为 Local 的返回位置。 */
  displacedCheckout: WorktreeDisplacedCheckout
  /** 反向 Handoff 后 Local 应恢复的位置；正向由后端自动使用任务提交的 detached HEAD。 */
  releaseCheckout?: WorktreeDisplacedCheckout
  /** 与事务一一对应的持久里程碑；恢复时必须更新原消息，不能插入重复卡片。 */
  milestoneMessageId: string
  startedAt: number
  /** 仅在自动恢复无法安全完成或回滚时存在；存在期间必须阻止继续发送。 */
  failure?: WorktreeHandoffFailure
}

export type WorktreeHandoffMilestoneStage =
  | "preflight"
  | "captureSource"
  | "clearSource"
  | "releaseSource"
  | "checkoutTarget"
  | "applyTarget"
  | "verifyResult"
  | "commitSession"

export type WorktreeHandoffMilestoneStatus =
  | "running"
  | "completed"
  | "failed"
  | "recovering"
  | "rolledBack"

export interface WorktreeHandoffMilestoneWorkspace {
  path: string
  name: string
  kind: "main" | "managed" | "external"
  branch?: string
  head?: string
}

/** Handoff 里程碑只保存稳定事实；展示文案始终按当前界面语言实时生成。 */
export interface WorktreeHandoffMilestone {
  transactionId: string
  source: WorktreeHandoffMilestoneWorkspace
  target: WorktreeHandoffMilestoneWorkspace
  taskBranch: string
  movedChanges: boolean
  status: WorktreeHandoffMilestoneStatus
  currentStage: WorktreeHandoffMilestoneStage
  completedStages: WorktreeHandoffMilestoneStage[]
  startedAt: number
  updatedAt: number
  completedAt?: number
  failure?: WorktreeHandoffFailure
}

/**
 * 对话当前实际使用的工作区。托管工作树始终是稳定中枢；切到 Local 后只改变
 * activeWorkspace，不丢弃原绑定，因而可以从任意 Local 再返回同一个托管工作树。
 */
export type WorktreeActiveWorkspace =
  | { kind: "managed" }
  | {
    kind: "local"
    path: string
    displacedCheckout: WorktreeDisplacedCheckout
    /** thread 尚未 fork 时也能立即把工具与下一轮发送解析到目标的相对 cwd。 */
    cwd?: string
  }

/** 会话绑定的 worktree 元数据；path 由后端生成返回，前端不自行拼路径 */
export interface SessionWorktree {
  /** 稳定身份；与目录和当前分支解耦，供持久快照 ref 使用。 */
  id: string
  /** worktree 目录绝对路径 */
  path: string
  /** worktree 当前承载的任务分支；首次 Handoff 可由用户编辑。 */
  branch: string
  /** 创建时的基准分支 */
  baseBranch: string
  /** 主仓库根。冗余存储：项目记录被删除后清理/合并仍需它 */
  projectPath: string
  /** 当前实际使用的 checkout；旧数据加载时迁移为 managed。 */
  activeWorkspace?: WorktreeActiveWorkspace
  /** 尚未由会话索引确认完成的 Handoff；启动时必须先恢复或回滚再允许发送。 */
  handoff?: WorktreeHandoffTransaction
  /** 最近一次在该工作树中运行 thread 的真实 cwd，供自动清理后还原真实 pwd。 */
  cwd?: string
  /**
   * 自动清理前已经持久化的快照事实。它只保存恢复所需的原 HEAD 与 snapshot commit，
   * 不缓存 available/restorable 等派生状态；目录与 ref 的现状仍由后端实时核对。
   */
  cleanupSnapshot?: {
    headCommit: string
    snapshotCommit: string
    createdAt: number
    reason: "archive" | "quota"
  }
  /** 兼容 0.2.5 已落盘数据；加载时迁移为 cleanupSnapshot 后删除。 */
  archivedSnapshot?: {
    headCommit: string
    snapshotCommit: string
    createdAt: number
  }
  createdAt: number
}

/**
 * 一条会话/对话。
 *
 * 会话本体在宿主上（id 即宿主的会话 id）：列表、标题、项目归属、归档、置顶、模型与权限选择、
 * 上下文用量与历史消息都以宿主为准，由 session store 跟随宿主的会话目录同步过来。
 * 已加载的消息不在这里，在工作区的消息 store（stores/react/session-messages.ts）：流式增量不改动会话对象。
 * 草稿、输入历史等只属于本机界面的状态存在渲染进程的偏好里（见 session-local-state.ts）。
 */
/**
 * 会话的来源（宿主会话目录的 `app`）：哪个外部应用（`ftai app` 的 profile）或一方插件（插件名）建的，列不列在会话列表里。
 */
export interface SessionApp {
  profile: string
  /** 为 false 时不进侧栏与搜索；外部应用建的打开时只读，提示到应用里查看（lib/session-app.ts）。 */
  listed: boolean
  /** 一方插件建的不列出的会话：从插件自己的页面打开，照常能对话。 */
  editable: boolean
}

/** 会话的已读状态：最近一轮怎么结束（会话目录），与已读时间、手动标的未读（工作区登记）。时间都是会话所在宿主的钟。 */
export interface SessionReadState {
  /** 最近一轮的结束；还没结束过一轮时为 null。 */
  lastTurnEnd: { at: number; reason: string } | null
  readAt: number
  markedUnread: boolean
}

/**
 * 一个会话输入框的草稿与输入历史：只属于本机界面，随本机状态持久化（stores/session-local-state.ts）。
 * 每次按键都会写，所以不挂在会话对象上，而是按会话存在工作区的草稿 store：只看会话元数据的订阅者不因打字被唤醒。
 */
export interface SessionDraft {
  /** 该会话的输入框草稿；切会话复原、关掉再回来保留 */
  draft?: string
  /** 当前输入框草稿将作为 Goal 发送；与文本一样按会话隔离并持久化。 */
  draftGoal?: boolean
  /** 该会话下一条消息的附件草稿；与文本草稿一样按会话隔离。 */
  draftAttachments?: ChatAttachment[]
  /** 该会话下一条消息的引用草稿；随会话索引持久化（快照内容不大，可直接存）。 */
  draftReferences?: ChatReference[]
  /** 下一轮待发送的 Review / 文件行评论；两个面板与 composer 都投影此唯一副本。 */
  draftReviewComments?: ReviewComment[]
  /** 该会话下一条消息显式选择的 Skill；发送时转换为结构化 UserInput::Skill。 */
  draftSkills?: ChatSkill[]
  /** 该会话独立的 prompt 输入历史；只存已发送文本，不跨会话共享。 */
  promptHistory?: string[]
}

export interface Session {
  id: string
  /** 建它的外部应用；用户自己建的没有。 */
  app?: SessionApp
  /** 仅当前 App 生命周期存在的运行时会话；不得进入会话列表或任何持久化链路。 */
  ephemeralKind?: "sideChat"
  /** 所属项目；null 表示无项目对话（不属于任何项目，在侧栏项目外单独显示） */
  projectId: string | null
  /** 所在的远程设备（`server_id`）；本机的会话没有。远程会话里绑本机的功能收起（lib/session-location.ts）。 */
  device?: string
  /** 显示名：宿主按首条消息自动生成，或用户改过的名字 */
  title: string
  /** 会话当前的工作目录（切换过时是切换后的目录）；宿主上还没有这个会话时为空。 */
  cwd?: string
  /**
   * worktree 意向：新对话页选了「新工作树」但尚未发送首条消息。
   * 发送时消费（真正创建 worktree）后清除；挂在 pending 会话上不落盘，弃聊天然无残留。
   */
  worktreePlan?: WorktreePlan
  /** 已创建的 worktree 绑定；创建成功后写入并持久化，清理后清除。 */
  worktree?: SessionWorktree
  /** 工作树创建失败的持久化阻塞态；清除前该会话不能发送其他消息。 */
  worktreeCreationFailure?: WorktreeCreationFailure
  /** 最近一次用户发送的时间（没有发送过时是创建时间）；侧栏、托盘、搜索与工作树清理都按它排序 */
  updatedAt: number
  /** 置顶：在会话列表顶部单独成组 */
  pinned?: boolean
  /** 归档：从列表中隐藏（不在列表展示） */
  archived?: boolean
  /**
   * 新对话页草稿态：点「新对话」进入新对话页时创建的空会话，宿主上还没有它。
   * 发出首条消息前，不进侧栏可见列表、不落盘（重启不残留）；发消息即转正（清除此标记），
   * 由对话服务用同一个 id 在宿主上建会话。
   */
  pending?: boolean
  /**
   * Agent 预设：还没建的新对话是用户在输入框旁选的（undefined 表示用默认预设），建了的是宿主记下的（建立时定下，之后不变）。
   */
  agentPreset?: string
  /** 该会话记忆的模型选择；undefined 表示未记过，回退全局（老数据兼容） */
  selectedProviderName?: string
  selectedModel?: string
  /** 该会话记忆的推理强度；undefined 表示未记过，回退默认 ("medium") */
  reasoningEffort?: ActiveChatReasoningEffort
  /**
   * 已读状态（宿主记录，项目规格文档「状态优先级与宿主已读算法」）：未读与出错由它算（lib/sidebar-sessions.ts）。
   * 宿主不记已读（旧版远程设备）或还没建出来的新对话没有，界面不显示它的未读与出错。
   */
  readState?: SessionReadState
  /** 权限模式：请求批准 / 替我审批（默认） / 完全访问。undefined 回退为 "autoReview"。 */
  permissionMode?: PermissionMode
  /** 联网搜索；新会话及旧数据迁移均默认开启，状态层始终维护明确布尔值。 */
  webSearchEnabled: boolean
  /** 数据菜单的会话级勾选（宿主的 `ftaiDataSources` 投影）；undefined / 空数组均表示未启用任何数据源。 */
  dataSourceSelections?: DataSourceSelection[]
  /** 宿主报告的上下文占用；还没有模型请求报告用量时为空。 */
  contextUsage?: SessionContextUsage
}

/** 助手消息内联的报告引用，直接渲染避免异步拉取 */
export interface ReportRef {
  title: string
  markdown: string
}

/** 本轮改动里的一个文件，取自宿主写在会话日志里的改动记录。 */
export interface TurnChangeFileSummary {
  /** 在这一轮的工作目录内为相对路径，否则为绝对路径。 */
  path: string
  /** 改名前的路径，规则同 `path`。 */
  oldPath?: string
  kind: "add" | "update" | "delete"
  added: number
  removed: number
  /** 二进制文件：没有行数，对比只给提示。 */
  binary?: boolean
  /** 超过宿主保存的单文件上限：没有行数与对比。 */
  tooLarge?: boolean
}

/** 一轮最终的文件改动；供本轮改动卡片、生成文件卡片与审阅面板「上一轮」。 */
export interface TurnChangeSummary {
  /** 记录所在的会话，与 `seq` 一起定位记录（读两侧内容时用）。 */
  sessionId: string
  /** 记录在会话日志里的序号；同一轮记录多次时以序号大的为准。 */
  seq: number
  /** 宿主写下记录的时间（毫秒）。 */
  recordedAt: number
  turnId: string
  /** 这一轮的工作目录，相对路径以它为准。 */
  cwd: string
  /** 工作目录相对仓库根的路径（以 `/` 结尾，就是仓库根时为空串）；不在仓库里时没有。 */
  repositoryPrefix?: string
  /** 按宿主的顺序；下标就是读两侧内容时的文件下标。 */
  files: TurnChangeFileSummary[]
  /** 全部改动的文件数，含超出宿主上限未列出的。 */
  total: number
}

/** 模型用 `present` 交付的文件。 */
export interface PresentedFile {
  /** 交付事件在会话日志里的序号：同一条事件重复到达时据此去重。 */
  seq: number
  /** 绝对路径。 */
  path: string
  description?: string
}

/** 宿主在一轮里留下的产出：改动记录，或 `present` 交付的文件。 */
export type TurnOutput =
  | { kind: "changes"; changes: TurnChangeSummary }
  | { kind: "presented"; seq: number; files: PresentedFile[] }
  | { kind: "stockCard"; snapshot: StockCardSnapshot }

/** 系统里程碑的稳定类型；交互不能依赖已翻译、可能随语言变化的正文。 */
export interface SystemNoteMetadata {
  kind: "worktreeCreateFailed" | "goalPrompt"
}

/**
 * 由内置提示词展开而来的用户消息的对外说法。
 *
 * 提示词本体动辄上百行审查标准，直接摊在气泡里会把会话开头淹掉。带上摘要后气泡
 * 只显示这一句并标注来源，原文按需展开——发给模型的仍是 `content` 的完整原文，
 * 摘要只影响显示与标题生成。
 */
export interface PromptDigest {
  /** 来源的稳定标识（如功能 id），供记录与排查；不能依赖可能随语言变化的摘要正文。气泡上统一标注「内置提示词」。 */
  kind: string
  /** 一句话摘要。生成时按当时界面语言定稿，与提示词本体同语言。 */
  summary: string
}

export interface WorktreeHandoffSystemNoteMetadata {
  kind: "worktreeHandoff"
  handoff: WorktreeHandoffMilestone
}

/**
 * 定时任务投递来的提醒（宿主到点投进会话，会话随之运行一轮）。正文是当时发出的指令，标题按任务名现算；
 * 同一会话里同时到点的重复任务合在一条提醒里。
 */
export interface ScheduleSystemNoteMetadata {
  kind: "schedule"
  scheduleIds: string[]
  /** 投递的消息 id，与任务发送记录里的 `messageId` 相同。 */
  deliveryId: string
}

export type MessageSystemNoteMetadata =
  | SystemNoteMetadata
  | WorktreeHandoffSystemNoteMetadata
  | ScheduleSystemNoteMetadata

/** 一条消息 */
export interface Message {
  id: string
  /**
   * 前端创建用户消息时使用的稳定 ID。后端 transcript 里的展示 id 可能不同，
   * 历史合并必须用该字段保留本地原始正文和结构化引用。
   */
  clientUserMessageId?: string
  /** 宿主记录里对应的 id：用户消息的条目 id，Goal 提示的 Goal id。 */
  backendItemId?: string
  sessionId: string
  role: MessageRole
  /** 对应的后端助手 turn；“上一轮”和历史总结卡以此精确定位。 */
  turnId?: string
  /** 一个后端 turn 内多次 user input 时，标识该助手片段回应哪条稳定前端用户消息。 */
  responseToClientUserMessageId?: string
  /** 这一轮完成了 Goal 时 Goal 一共运行的轮数，显示在回答的操作行。 */
  completedGoalRounds?: number
  /** 文本/markdown；助手流式时逐步拼接 */
  content: string
  /** 用户消息携带的附件元数据；不保存普通文件内容或图片 Base64。 */
  attachments?: ChatAttachment[]
  /** 用户消息携带的引用；快照内容随消息持久化，供历史回放时还原 pill。 */
  references?: ChatReference[]
  /** 该用户轮次实际发送的本地审阅评论，供本地历史可靠回放。 */
  reviewComments?: ReviewComment[]
  /** 仅系统里程碑使用的结构化元数据。 */
  systemNote?: MessageSystemNoteMetadata
  /** 内置提示词展开而来的用户消息：气泡显示这份摘要，原文折在展开里。 */
  promptDigest?: PromptDigest
  /** 用户显式选择的 Skill；与正文分离，确保后端按结构化输入强制注入。 */
  skills?: ChatSkill[]
  /** 模型思考内容；与最终正文分开，便于折叠展示 */
  reasoning?: string
  /** 仅助手消息携带 Agent Loop 步骤 */
  steps?: AgentStep[]
  /** 助手最终产出的报告 */
  report?: ReportRef
  /** 这一轮的文件改动（宿主的改动记录）。 */
  turnChanges?: TurnChangeSummary
  /** 这一轮 `present` 交付的文件，按交付顺序。 */
  presentedFiles?: PresentedFile[]
  /** 这一轮用的模型与 token 用量，记在这一轮最后一条回答上。 */
  turnUsage?: TurnUsage
  /** 由支持快照的客户端创建；旧消息缺失此标记时只能按实时行情兼容展示。 */
  stockCardSnapshotVersion?: 1
  /** rollout 为权威源，这里仅缓存已恢复或刚保存的卡片快照。 */
  stockCardSnapshots?: StockCardSnapshot[]
  /** 后端 ThreadItem 流：工具调用/文件改动/计划等，按 type 区分；reasoning 整块也走这里 */
  items?: ChatItem[]
  /** 有序内容块：按后端事件到达顺序穿插 text/reasoning/tool，渲染只看它；空则回退 content */
  blocks?: ChatBlock[]
  createdAt: number
  /** 最近一次收到流式事件的时间，用于异常退出后冻结真实耗时以及判定上游是否真正静默无响应。 */
  lastActivityAt?: number
  /** 收到 `block-start(reasoning)` 但尚未收到明文思考增量时的开始时刻（纯流式瞬态，不落盘）。 */
  hiddenReasoningStartedAt?: number
  /** 结束时刻：助手流式结束（done/stopped/error）时写入，用于固定耗时与完成时间展示 */
  endedAt?: number
  status?: MessageStatus
  /** 终态错误：独立于正文存放，渲染时追加在已有对话流之后，不覆盖已输出内容。 */
  error?: ChatErrorInfo
  /** 后端自动恢复过程。retrying 不会改变消息的 streaming 状态。 */
  retryState?: ChatRetryState
  /** 生成被停止或意外中断；与 error 互斥。 */
  interruption?: ChatInterruptionInfo
  /** 记录中断发生在普通回复还是上下文压缩，供历史恢复和状态展示区分。 */
  operation?: "turn" | "compaction"
}

/** 一轮里各次模型调用的合计。 */
export interface TurnUsage {
  /** 用过的模型（路由与模型 id），按首次用到的顺序；轮次中途换了模型时不止一个。 */
  models: { providerName: string; model: string }[]
  /** 各次调用报的用量之和；没有一次报过用量时（有的第三方接口不报）没有。 */
  tokens?: TurnTokenUsage
}

/** token 用量：输入含缓存命中的部分。 */
export interface TurnTokenUsage {
  inputTokens: number
  cachedInputTokens: number
  outputTokens: number
}

/** Agent Loop 的单个工具调用步骤 */
export interface AgentStep {
  id: string
  messageId: string
  /** 工具名，如 getKline / queryFinancials */
  toolName: string
  /** 中文展示名，如「取 K 线」 */
  toolLabel?: string
  args: Record<string, unknown>
  /** 工具返回，序列化为文本片段 */
  result?: string
  status: AgentStepStatus
  startedAt: number
  endedAt?: number
  error?: string
}

/** 正文的阶段：`commentary` 是过程说明，`final_answer` 是最终回答。 */
export type MessagePhase = "commentary" | "final_answer"

/** 宿主日志里的 JSON 值（工具参数等）。 */
/** 宿主给的中英两份文字，显示时按界面语言取（lib/localized-text.ts）。 */
export interface LocalizedText { en: string; zh: string }

export type JsonValue = number | string | boolean | JsonValue[] | { [key: string]: JsonValue | undefined } | null

/** 工具卡片的状态。 */
export type ChatItemStatus = "inProgress" | "completed" | "failed"

/**
 * 审批的是什么：执行命令、写文件、使用其他工具，或浏览器的站点访问、上传权限（`browserPermission`：宿主的浏览器插件
 * 出卡，卡片显示站点与网址，选项是授权范围）。
 */
export type ApprovalKind = "commandExecution" | "fileChange" | "toolCall" | "browserPermission"

export type CommandApprovalDecision =
  | "accept"
  | "decline"
  | "cancel"

export type ApprovalDecision = CommandApprovalDecision

export interface ApprovalChoice {
  id: string
  decision: ApprovalDecision
  label: string
  description?: string
  recommended?: boolean
  /** 仅命令审批使用：选择后把这个前缀写成命令规则，以它开头的命令不再询问。 */
  commandPrefixGrant?: string[]
  /** 仅 MCP 工具审批使用：本次对话内不再询问这个工具，或写进它的配置始终允许。 */
  mcpApprovalGrant?: "session" | "always"
  /** 仅浏览器权限卡（站点卡、上传卡）使用：这个选项授权到哪个范围。 */
  browserGrant?: BrowserPermissionGrant
  /** 仅电脑操控的审批卡使用：本会话记住或始终允许这个应用。 */
  computerUseGrant?: "session" | "always"
  /** 仅自定义审批卡扩展使用：向注册的提供方回传用户选中的选项 id。 */
  customChoice?: { providerId: string; choiceId: string }
}

/**
 * 待审批项：独立于对话消息的浮层审批卡片数据。
 * 不写入 message.blocks——审批在输入框上方浮层弹出，用户决策后直接移除，不在对话流留痕。
 */
export interface PendingApproval {
  type: "approval"
  blockId: string
  /** 归属会话：多会话并发时浮层只显示当前会话的待审批 */
  sessionId: string
  /** 宿主的审批请求 id；前端自己发起的审批没有，填 blockId。 */
  requestId: string
  kind: ApprovalKind
  title: string
  command?: string
  reason?: string
  approvalChoices?: ApprovalChoice[]
  /** 仅浏览器权限卡使用：卡片显示的站点、网址、来源浏览器与上传文件（标题与选项另按当前语言生成）。 */
  browserPermission?: BrowserPermissionCard
  decision?: ApprovalDecision
  decided?: boolean
}

/** 模型提问的待处理交互：与审批共用输入框浮层，但保持独立的 answers 回包协议。 */
export interface PendingUserInput {
  type: "userInput"
  blockId: string
  /** 归属会话：多会话并发时只在对应会话展示。 */
  sessionId: string
  requestId: string
  questions: UserInputQuestion[]
}

export type PendingInteraction = PendingApproval | PendingUserInput

/**
 * 模型正在流式生成工具调用参数时的瞬态进度（尚未收到持久 `tool/call`，不落盘）。
 * 持久 `tool/call` 到达后清除该字段，同一张卡片原地过渡为本地执行态。
 */
export interface ToolInputStreamState {
  /** 已接收参数 UTF-8 字节数（用于判断是否达到可展开预览门槛）。 */
  bytes: number
  /** 按流式增量估算的已生成 token 数。 */
  estimatedTokens: number
  /** 开始流式生成该工具参数的时刻（毫秒时间戳）。 */
  startedAt: number
  /** 写入/编辑/命令类工具达到体积门槛后的尾部内容预览（最多保留约 4 KB）。 */
  preview?: string
  /** 尾部预览是否已从头部截断（仅展示末尾片段）。 */
  previewTruncated?: boolean
  /** 同一条模型回复已切到后续工具调用，当前工具参数已流完、正等待整条回复落盘后执行。 */
  frozen?: boolean
}

/** 工具卡片的生命周期：调用开始时建卡，拿到结果后整张换成完成的卡片。 */
export type ToolLifecycleEvent =
  | { stage: "started"; item: ChatItem }
  /** 还在运行的卡片有了新内容（如流式参数进度或插件工具的标题）；已经完成或没有这张卡片时不起作用。 */
  | { stage: "updated"; item: ChatItem }
  | { stage: "completed"; item: ChatItem }
  /** 流式阶段建出的未落盘工具卡片被截断或放弃时移除，避免残留永久运行态。 */
  | { stage: "discarded"; id: string }

/**
 * 工具卡片：一轮里按顺序出现的工具调用与上下文压缩。由 services/rust 按宿主的会话事件生成，实时与历史还原同一来源
 * （见 chat-events.ts 的 toolCardItem 与 compactionItem）；id 是宿主的调用 id 或压缩 id，完成时按它换掉同一张卡片。
 */
export type ChatItem =
  /** 通用工具卡片。`output` 是给用户看的结果（数据工具是插件另给的展示内容），失败时原因在 `error`。 */
  | {
      type: "toolCall"
      id: string
      tool: string
      arguments: JsonValue
      status: ChatItemStatus
      output: string | null
      /** 宿主保存的工具结果图片；展开卡片时经 service 读取，不把附件 id 当作网络地址。 */
      resultImages?: { sessionId: string; attachmentId: string }[]
      error: { message: string } | null
      durationMs: number | null
      /** `chat_create` 建出的对话（宿主插件 sessions 写在结果的 meta 里，模型看不到），回答下方据此显示「打开聊天」。 */
      createdSessionId?: string
      /** 委派（`subagent`、`subagent_fork`）建出的子 agent 会话，轨迹里的委派行据此打开它；见 chat-events 的 subAgentSessionOf。 */
      subAgentSessionId?: string
      /** 插件工具给的卡片标题（工具定义的 `presentCall`、`presentResult`）；有中英两份的显示时按界面语言取。 */
      displayTitle?: string | LocalizedText
      /** 内置 FTShare 数据源的 `data_query` 被网关以限额、短时限流或套餐受限拒绝（宿主插件 data-sources 写在结果的 meta 里，模型看不到）；轨迹行据此标出状态，回答下方据此显示提示卡。 */
      ftshareLimit?: FtshareLimitNotice
      /** 工具写在 `tool/result.meta` 里给界面的内容，模型看不到，格式归工具所有。 */
      meta?: JsonValue
      /** 模型仍在流式生成工具参数时的瞬态进度；持久 `tool/call` 到达后清除。 */
      streamingInput?: ToolInputStreamState
    }
  /** 浏览器工具（`namespace` 是浏览器工具的命名空间）：结果是说明文字与截图，截图按附件地址读。 */
  | {
      type: "dynamicToolCall"
      id: string
      namespace: string | null
      tool: string
      arguments: JsonValue
      status: ChatItemStatus
      contentItems: ({ type: "inputText"; text: string } | { type: "inputImage"; imageUrl: string })[] | null
      success: boolean | null
      durationMs: number | null
      /** 模型仍在流式生成工具参数时的瞬态进度；持久 `tool/call` 到达后清除。 */
      streamingInput?: ToolInputStreamState
    }
  /** 命令执行（bash、pwsh）；输出是结束后的完整输出。 */
  | {
      type: "commandExecution"
      id: string
      command: string
      /** 模型给这次命令写的说明（bash、pwsh 必填的 `description` 参数原文），界面经 `toolDisplayTitle` 取作标题。 */
      displayTitle?: string
      cwd: string
      status: ChatItemStatus
      aggregatedOutput: string | null
      durationMs: number | null
      /** 工具执行已收敛，但被中止而非执行失败；不把中止伪装成退出码错误。 */
      aborted?: boolean
      /** 模型仍在流式生成命令参数时的瞬态进度；持久 `tool/call` 到达后清除。 */
      streamingInput?: ToolInputStreamState
    }
  /** 联网搜索：`queries` 是这次调用的全部查询词，`query` 是拼起来的显示文本，`results` 是搜到的网页。失败的搜索按通用工具卡片显示。 */
  | { type: "webSearch"; id: string; query: string; queries: string[]; results?: { url: string; title?: string }[] }
  /**
   * 带界面的 MCP 工具调用（MCP App）：服务器、工具名、界面地址与完整结果取自宿主插件写进 `tool/result.meta` 的内容，
   * 实时与历史还原同一来源。只有成功的调用才有，其余 MCP 工具调用按普通工具卡片（toolCall）显示。
   */
  | {
      type: "mcpToolCall"
      id: string
      server: string
      /** 能力包自带的服务器：所属能力包的 id（卡片上标出「来自 某能力包」）。 */
      pack?: string
      /** 服务器自己的工具名。 */
      tool: string
      status: ChatItemStatus
      arguments: JsonValue
      resourceUri: string
      result: McpAppToolResult
      durationMs: number | null
    }
  /** 模型写下的待办清单（todo_write）。 */
  | { type: "todoList"; id: string; todos: ChatTodo[]; status: ChatItemStatus }
  /** 自动压缩的失败原因随工具行展示；手动压缩由消息的终态错误展示。 */
  | { type: "contextCompaction"; id: string; status?: ChatItemStatus; error?: Extract<ChatErrorInfo, { type: "compaction" }> | null }

/** 模型向用户提的单个问题。 */
export interface UserInputQuestion {
  id: string
  header: string
  question: string
  /** 问题的补充说明（Markdown），如待审批的计划全文。 */
  detail?: string
  isOther?: boolean
  isSecret?: boolean
  isMultiSelect?: boolean
  options?: { label: string; description?: string }[]
}

/**
 * 有序内容块：一个 turn 内按宿主事件到达顺序穿插的文本/思考/工具调用/问答。
 * 渲染时 text 不折叠，reasoning/tool 默认折叠可展开；
 * 审批不进消息；userInput 未决策时由输入框浮层展示，决策后在活动记录中显示问答摘要。
 */
export type ChatBlock =
  | {
      type: "text"
      text: string
      itemId?: string
      /** 流式输出的这段正文落盘后在会话日志里的 seq；从历史还原的写在 `itemId`（`text:<seq>`）里，不另记。 */
      seq?: number
      /** 后端标记的正文阶段：commentary 是过程说明、final_answer 是最终回答；旧模型不带则未知 */
      phase?: MessagePhase
    }
  /** 终态错误块。 */
  | {
      type: "error"
      error: ChatErrorInfo
      retryCount?: number
    }
  | {
      type: "reasoning"
      /** 后端 reasoning item id，用于关联 delta、completed 与准确起止时间 */
      itemId?: string
      text: string
      /** 思考开始时刻：优先取后端 item/started 时间，缺失时取首个 delta 到达时间 */
      startedAt: number
      /** 思考结束时刻：出现正文/工具即思考告一段落，流式结束兜底补；未设=进行中 */
      endedAt?: number
    }
  | {
      type: "tool"
      item: ChatItem
      /** 工具开始时刻：进行中的行据此显示已用时长；旧数据缺失时不显示 */
      startedAt?: number
      /** 工具结束时刻（完成或失败）；未设=进行中 */
      endedAt?: number
    }
  | {
      type: "userInput"
      blockId: string
      requestId: string
      questions: UserInputQuestion[]
      answers?: Record<string, string[]>
      continued?: boolean
      interrupted?: boolean
      decided?: boolean
    }
  /**
   * 这一轮里建出的子 agent（宿主在父会话里记的 `subagent/catalog`）。不画出来，只供摘要卡片列出子 Agent、
   * 回报与结束的步骤取名；`label` 是委派时的描述。
   */
  | { type: "subagent"; sessionId: string; label?: string }
  /**
   * 子 agent 回报（`message`，`text` 是它发来的内容）或结束（`settled`，没有正文）：宿主投递给父会话的消息，
   * 和工具调用一样是这一轮执行轨迹里的一步，随轨迹折叠。`itemId` 按会话日志的事件序号，历史与实时同一个。
   */
  | { type: "subagentNote"; itemId: string; subAgentSessionId: string; event: "message" | "settled"; text: string }
  /** Orchestrator 模式里执行模型交回规划模型：这一轮轨迹里的一步，`text` 是它的报告。`requested` 表示交回是宿主要求的（执行过长，或执行中用户发来了消息）。 */
  | { type: "handback"; itemId: string; text: string; requested?: boolean }

/** Skill：可复用的投研能力/提示词模板 */
export interface Skill {
  /** 开关的键（宿主列表的 `id`）；斜杠菜单与能力包里构造的条目用 SKILL.md 路径或名字。 */
  id: string
  /** 显示名：`agents/ftai.yaml` 的显示名，没有时是 `configName`。 */
  name: string
  description: string
  enabled: boolean
  createdAt: number
  path?: string
  /** 来源：`repo`（项目）、`user`、`pack`（能力包）、`system`（内置）、`plugin`（插件注册的）。 */
  scope?: string
  shortDescription?: string
  /** `/<name>` 里的名字。 */
  configName?: string
  /** 能力包里的：所属能力包的 id。能力包关着时不生效。 */
  pluginId?: string
  uninstallable?: boolean
  /** 开着却没生效：被这个更优先的同名 Skill（SKILL.md 路径）盖住。 */
  shadowedBy?: string
  sourceType?: "local" | "git" | "url" | "document"
  source?: string
}

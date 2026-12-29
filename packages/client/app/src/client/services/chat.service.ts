import type { ActiveChatReasoningEffort, AgentStep, AgentStepStatus, ApprovalDecision, ApprovalKind, ChatAttachment, ChatErrorInfo, ChatReference, ChatSkill, ChatTodo, ChatUserInput, LocalizedText, Message, MessagePhase, PermissionMode, ReviewComment, Session, Skill, ToolLifecycleEvent, TurnOutput, TurnUsage, UserInputQuestion } from "@/types"
import type { MessagePosition } from "@/lib/chat-reference"
import type { StockCardSnapshot } from "@/types/stock-quote"
import type { BrowserPermissionCard, BrowserPermissionGrant } from "@/types/browser-permission"
import type { UnlistenFn } from "@/lib/ipc"

/** 一次模型请求的 token 用量（埋点用）：输入含缓存部分。 */
export interface ChatRequestUsage {
  totalTokens: number
  inputTokens: number
  cachedInputTokens: number
}

/** 宿主取走了、却没写进对话的一条用户消息；`input` 按宿主收到的内容还原。 */
export interface DroppedMessage {
  clientUserMessageId: string
  input: ChatUserInput
}

/**
 * 对话流式事件：单一判别联合。
 * store 用 for-await 逐个消费，按 type 更新占位消息的 steps/content/report/status。
 * 一段流可以跨多轮：每轮以 `turn-started` 开始，以 `done` / `interrupted` / `error` 结束。
 */
export type ChatStreamEvent =
  | { type: "turn-started"; turnId: string; operation: "turn" | "compaction" }
  /**
   * 宿主记下了一条用户消息：一轮的输入，或插进这一轮的插话。`clientUserMessageId` 是界面发送时分配的 id，
   * 宿主自己生成的消息没有；`input` 是按宿主记录还原的输入，界面没有这条消息时据此补上气泡。
   */
  | { type: "user-message"; itemId: string; clientUserMessageId?: string; turnId: string; input: ChatUserInput }
  | { type: "step-start"; step: AgentStep }
  | { type: "step-end"; stepId: string; status: AgentStepStatus; result?: string; error?: string }
  | { type: "text-delta"; delta: string; itemId?: string; phase?: MessagePhase }
  /** agentMessage 完成时才拿到阶段标记（started 时可能还没有），补写到对应正文块。 */
  | { type: "text-phase"; itemId: string; phase: MessagePhase }
  /** 一段正文落盘了，`seq` 是它在会话日志里的位置：流式时的 `itemId` 按那次模型调用编，与历史还原的不同，靠它对上同一段。 */
  | { type: "text-settled"; itemId: string; seq: number }
  | { type: "reasoning-delta"; itemId: string; delta: string; startedAt?: number }
  /** 流式活性心跳：收到 `block-start` 或无可见卡片的流式增量时刷新活跃时间；`reasoning` 表示已进入无明文思考阶段。 */
  | { type: "stream-activity"; kind: "stream" | "reasoning"; startedAt?: number }
  | { type: "tool-lifecycle"; event: ToolLifecycleEvent }
  | { type: "reasoning-full"; itemId: string; text: string; startedAt?: number; endedAt: number }
  /** 宿主留下了这一轮的产出：文件改动记录，或 `present` 交付的文件。 */
  | { type: "turn-output"; turnId: string; output: TurnOutput }
  | {
      type: "retrying"
      error: ChatErrorInfo
      attempt?: number
      maxAttempts?: number
      /** 失败 attempt 中尚未 completed 的内联输出，重试前必须撤销。 */
      discardItemIds?: string[]
    }
  /**
   * 这一轮被中断。`cause` 是宿主记的原因：`user` 为用户停止（停止按钮、暂停 Goal 等，不限于这个界面），
   * `autoReviewLimit` 为自动审批在这一轮里拒绝过多、宿主中断了这一轮，`maxTokens` 为单次回复触及输出上限被截断；其他中断不带。
   */
  | { type: "interrupted"; endedAt?: number; cause?: "user" | "autoReviewLimit" | "maxTokens"; turnUsage?: TurnUsage }
  | {
      type: "done"
      messageId: string
      /** 本轮底层模型采样请求总次数（含重试）。 */
      samplingRequestCount?: number
      /** 本轮底层模型采样重试/失败次数。 */
      samplingRetryCount?: number
      /** 本轮最后一次成功请求的用量（埋点用）；适配器没报时没有。 */
      usage?: ChatRequestUsage
      /** 这一轮用的模型与用量的合计（三种终态都带），记到这一轮最后一条回答上。 */
      turnUsage?: TurnUsage
    }
  /** `dropped` 是这一轮取走了、却没写进对话的用户消息（第一步之前就被插件拦下或失败）：宿主不再留着它们，由界面安置。 */
  | { type: "error"; error: ChatErrorInfo; turnUsage?: TurnUsage; dropped?: readonly DroppedMessage[] }
  /** 这一轮里 Goal 完成了；`rounds` 是它一共运行的轮数。 */
  | { type: "goal-completed"; rounds: number }
  /** 这一轮建出了一个子 agent：`sessionId` 是它的会话，`label` 是委派时的描述。 */
  | { type: "subagent-started"; sessionId: string; label?: string }
  /**
   * 宿主把子 agent 的回报（`message`）或结束通知（`settled`）交给了父会话：之前的输出到此为止，中间是一行提示，
   * 之后的输出接在后面。`text` 是回报的内容，结束通知没有。
   */
  | { type: "subagent-note"; itemId: string; turnId: string; subAgentSessionId: string; event: "message" | "settled"; text: string }
  /** 宿主把定时任务的提醒投递进会话、开始了这一轮：显示成一行提示，之后的输出回应它。 */
  | { type: "schedule-note"; itemId: string; turnId: string; deliveryId: string; reminders: { scheduleId: string; prompt: string }[] }
  /** Orchestrator 模式的交接：交给了执行模型，或执行模型交回。`text` 是交回时的报告，`requested` 表示交回是宿主要求的。 */
  | { type: "orchestrator-note"; itemId: string; turnId: string; form: "handoff" | "handback"; text: string; requested?: boolean }

export type ChatMessageRequest = {
  sessionId: string
  /** 插件、自动化或 MCP App 代发；只能收紧权限，不代表用户同意使用订阅。 */
  delegated?: boolean
  /** 前端用户消息 ID，用于后端历史与本地附件元数据稳定对齐。 */
  clientUserMessageId?: string
  content: string
  attachments?: ChatAttachment[]
  /** 用户从界面选中并引用的片段；序列化成独立的文本块随正文发送（见 lib/chat-reference.ts）。 */
  references?: ChatReference[]
  /** Review / 文件面板产生的可信本地行评论。 */
  reviewComments?: ReviewComment[]
  /** 用户从斜杠菜单显式选择的 Skill；写成正文前的 `/<name>`，由宿主注入 Skill 内容。 */
  skills?: ChatSkill[]
  model: string
  providerName: string
  /** 推理强度；只在模型支持这一档时给（见 lib/model-selection.ts 的 supportedEffort）。 */
  effort?: ActiveChatReasoningEffort
  /** 会话所属项目；第一次发送时会话建在这个项目里（null 表示不属于任何项目）。 */
  projectId: string | null
  /**
   * 这次发送的工作目录：项目会话取项目目录，worktree 会话取 worktree 里的目录；无项目时留空，
   * 由宿主用默认目录。与会话当前的工作目录不同时，发送前先切过去。
   */
  cwd?: string
  /** 本轮权限模式；后端据此直接放行、拒绝或发起审批。 */
  permissionMode: PermissionMode
  /** 宿主记下这条用户消息后触发（`turnId` 是它所在的一轮）；用于安全清理本轮草稿。 */
  onAccepted?: (acceptance: { turnId: string }) => void | Promise<void>
}

/**
 * 三种对话流（发送、压缩、跟随）共用的取消选项。两个信号互相独立：
 * - `stop`：请宿主停下这段运行（发送、跟随）或这次压缩。流照常交出宿主的事件，宿主回到空闲（压缩命令结束）时结束。
 *   调用时已经 aborted：发送与压缩不提交，流不交出事件即结束；跟随照样请宿主停下，再跟到回到空闲。
 * - `detach`：只解绑这个消费方，宿主照常运行。触发时挂着的 `next()` 立即以结束返回，缓冲里还没交出的事件丢弃、不算交付，
 *   之后不再交出事件，也不产出 error。提交之前解绑就不再提交；提交已经发出则只解绑，不重试，也不再回调 `onAccepted`。
 *   调用时已经 aborted：什么都不做（不提交、不请宿主停下、不影响这个会话现有的消费方），流立即结束。
 *
 * 解绑之后不再理会 `stop`；先停止再解绑时，停止请求照常发出。
 *
 * 同一个客户端服务实例里，一个会话同时只有一个消费方，三种流共享：一条流开始消费（第一次 `next()`）时，这个会话原有的
 * 消费方按解绑结束。不影响其他窗口与外部驱动端在宿主上的订阅。
 *
 * 交付位置按交出的事件推进：宿主的一次变化翻译出的整批事件都交出之后才推进。之后的跟随（`followSession`）从第一个没有
 * 完整交出的轮次开头补放，包括解绑期间已经结束的轮次；补放的事件沿用原来的轮次、消息与条目 id，消费方据此替换而不是追加。
 * 手动压缩不补放，结果在历史里。
 */
export interface ChatStreamOptions {
  stop?: AbortSignal
  detach?: AbortSignal
}

/** 一段运行要用的会话设置：交给宿主运行之前对齐（工作目录、权限预设与模型）。 */
export type ChatRunSetup = Pick<ChatMessageRequest, "model" | "providerName" | "effort" | "cwd" | "permissionMode">

/** 会话运行中追加的一条输入（排队或插话），带界面给这条用户消息分配的 id。 */
export type ChatFollowUpRequest = ChatUserInput & {
  delegated?: boolean
  sessionId: string
  clientUserMessageId: string
}

/** 宿主队列里的一条：排在当前这一轮之后（排队），或等着插进当前这一轮（插话）。 */
export type QueuedPrompt = {
  /** 宿主上的消息 id，删除、转成插话时用。 */
  id: string
  clientUserMessageId?: string
  steering: boolean
  /** 按宿主记录还原的输入。 */
  input: ChatUserInput
}

/** 会话的宿主队列与是否在运行；不在运行时队列停着，等下一次发送时先发出。 */
export type SessionQueue = {
  running: boolean
  items: QueuedPrompt[]
}

/**
 * 从会话的一轮分叉出新会话。`after`：新会话保留到这一轮结束（从回答分叉）；`before`：保留到这一轮开始之前
 * （编辑这一轮的用户消息后重发，新会话接替原会话）。
 */
export type ChatForkRequest = {
  sessionId: string
  /** 这一轮在界面上的 turn id（消息的 `turnId`）。 */
  turnId: string
  at: "after" | "before"
  /** 新会话的标题；不给时沿用原会话在宿主上的标题。 */
  title?: string
}

/**
 * 宿主请求用户批准的一次工具调用。`kind` 决定卡片标题（执行命令、写入文件、使用工具 `toolName`、浏览器的站点或上传权限）；
 * `command` 是卡片上原样显示的内容：命令原文、要写的文件路径，或其他工具的调用参数。
 */
export type ChatApprovalRequest = {
  id: string
  sessionId: string
  kind: ApprovalKind
  toolName: string
  /** 本次工具调用 id（自定义审批卡扩展回传授权范围时使用）。 */
  callId?: string
  /** 本次工具调用的原始参数 JSON 文本（供自定义审批卡扩展解析展示）。 */
  arguments?: string
  command?: string
  /** 申请方给的理由（如越出沙箱的说明）。 */
  reason?: string
  /** 工具自己给用户看的名字；没有时卡片显示 `toolName`。 */
  displayTitle?: LocalizedText
  /** 需要用户本人明确确认的敏感授权：即便在「完全访问」模式下也不得由界面自动放行。 */
  explicitUserConsent?: boolean
  /** 命令审批可选的「始终允许以"…"开头的命令」的前缀；没有时卡片不显示这一项。 */
  commandPrefix?: string[]
  /**
   * 审批的是 MCP 工具：服务器名与工具标题；`remember` 时卡片多出「本次对话内允许」「始终允许」
   * （工具设成总是询问时没有，同旧版）。
   */
  mcpTool?: { server: string; title: string; remember: boolean }
  /** 审批的是浏览器的站点访问或上传（kind 为 browserPermission）：卡片显示的站点、网址、浏览器与文件。 */
  browserPermission?: BrowserPermissionCard
  /**
   * 想代答、但没有「代答审批」授权的插件（包名，docs/plugins/capabilities.md）：卡上写明它建议批准，并可以授权它以后
   * 代答。只在本机的审批上：远程设备上的插件授权是那台设备上的事。
   */
  suggestedBy?: string
}

/**
 * 随「允许」一起交给宿主记下的放行：命令前缀写成命令规则，MCP 工具在本次对话内、始终不再询问，
 * 浏览器站点 / 上传的授权范围（允许一次、本对话内、总是允许），或电脑操控的应用授权范围。
 */
export type ApprovalGrant = {
  commandPrefix?: readonly string[]
  mcpApproval?: "session" | "always"
  browserGrant?: BrowserPermissionGrant
  computerUseGrant?: "session" | "always"
  /** 自定义审批卡扩展选中的选项（在向核心发送 approval.respond 前先回调提供方）。 */
  customChoice?: { providerId: string; choiceId: string }
}

/** 模型或插件在会话里向用户提的问题，等用户回答或关掉。 */
export type ChatQuestionRequest = {
  id: string
  sessionId: string
  questions: UserInputQuestion[]
  /** 插件发起的：可能不在进行中的一轮里，没有流式消息可挂时也要显示。 */
  standalone?: boolean
}

export type ChatInteractionRequest = ({ type: "approval" } & ChatApprovalRequest) | ({ type: "question" } & ChatQuestionRequest)

/**
 * 界面上一轮的 turn id（流式事件与消息里的 `turnId`）：宿主的轮次是会话内序号，加上会话 id 才全局唯一。
 * 各宿主的实现都按这个格式给出 turn id，状态层据此由会话与轮次算出它。
 */
export function chatTurnId(sessionId: string, turn: number): string {
  return `${sessionId}:${String(turn)}`
}

/** 一次手动压缩（`/compact`）的 turn id。实时的压缩流与历史还原给出同一个，重读历史时才能认出是同一次。 */
export function compactionTurnId(sessionId: string, commandId: string): string {
  return `${sessionId}:compact:${commandId}`
}

/** turn id 里的轮次序号（见 chatTurnId）；压缩等不是这种格式的为 undefined。 */
export function turnOfTurnId(turnId: string): number | undefined {
  const turn = Number(turnId.slice(turnId.lastIndexOf(":") + 1))
  return Number.isSafeInteger(turn) && turn > 0 ? turn : undefined
}

function messagesOfTurn(messages: readonly Message[], role: Message["role"], turn: number): Message[] {
  return messages.filter((message) =>
    message.role === role && !!message.content && message.turnId !== undefined && turnOfTurnId(message.turnId) === turn)
}

/** 消息在会话里的稳定位置；还没有轮次（刚发出、宿主未确认）时为 undefined。 */
export function messagePosition(messages: readonly Message[], messageId: string): MessagePosition | undefined {
  const message = messages.find((item) => item.id === messageId)
  const turn = message?.turnId === undefined ? undefined : turnOfTurnId(message.turnId)
  if (!message || turn === undefined) return undefined
  const index = messagesOfTurn(messages, message.role, turn).indexOf(message)
  return index < 0 ? undefined : { turn, index }
}

/** 引用的来源消息：先按 id 找，重开会话后 id 变了再按位置找。来源已被编辑或撤回时为 undefined。 */
export function referenceSourceMessage(
  messages: readonly Message[],
  origin: Extract<ChatReference["origin"], { type: "message" }>,
): Message | undefined {
  return messages.find((message) => message.id === origin.messageId)
    ?? (origin.position && messagesOfTurn(messages, origin.role, origin.position.turn)[origin.position.index])
}

/**
 * 对话接口。
 *
 * 流式用 async generator：mock 用 yield + await sleep 模拟「吐字 + 穿插步骤」；
 * 真实后端无论是 SSE 还是 ReadableStream，写一个 async function* 适配器即可，
 * service 接口形态保持不变。停止与解绑见 {@link ChatStreamOptions}。
 */
export interface ChatService {
  /**
   * 订阅宿主请求用户决定的审批与提问；常驻路由由 stores 层安装。没有订阅者时宿主按没人应答处理（拒绝）。
   */
  onInteractionRequest(handler: (request: ChatInteractionRequest) => void): UnlistenFn
  /**
   * 答复审批：允许这一次、拒绝，或撤回（会话中断、关闭）。
   * `grant` 是用户选「始终允许」时附带的授权（命令前缀、MCP、浏览器站点等）：允许这一次，并把它写成规则。
   */
  respondApproval(id: string, decision: ApprovalDecision, grant?: ApprovalGrant): Promise<void>
  /** 回答提问：按问题 id 给出所选的答案；`null` 表示用户没有回答就关掉了。 */
  answerQuestion(id: string, answers: Record<string, string[]> | null): Promise<void>
  /** 请求在用户答复之前已经不需要了（申请方撤回、轮次取消），界面上挂着的卡片应撤掉。 */
  onInteractionResolved(handler: (id: string) => void): UnlistenFn
  /** 输入框斜杠菜单里用户可以调用的 Skill：会话将使用的工作目录下的项目 Skill 与全局 Skill。 */
  listSkills(cwd: string): Promise<Skill[]>
  /** 读取会话历史里的一张图片附件（见 ChatAttachment.hostAttachment），返回 data URL。 */
  readImageAttachment(sessionId: string, attachmentId: string): Promise<string>
  /** 会话历史里的文件附件（见 ChatAttachment.hostAttachment）在宿主附件库里的只读副本的本机路径。 */
  fileAttachmentPath(attachmentId: string, name: string): Promise<string>
  /** 将 UI-only 行情快照追加到权威 rollout，不进入模型上下文。 */
  saveStockCardSnapshot(session: Session, snapshot: StockCardSnapshot): Promise<void>
  /**
   * 读取会话在宿主上的完整历史，供打开会话时还原内存里的消息；宿主上还没有这个会话时为空。
   * 最后一轮没有结束时，它的助手消息保持 streaming，由调用方决定按中断还是进行中呈现。
   */
  loadHistory(session: Session): Promise<Message[]>
  /**
   * 分叉出新会话，返回它的 id（宿主分配）。新会话继承的、还没运行的排队消息清掉。
   * 从侧聊分叉（侧聊里编辑重发）时新会话也是侧聊。
   */
  forkSession(request: ChatForkRequest): Promise<string>
  /**
   * 从会话最近一轮完成之后分叉出侧聊，返回它的会话 id（宿主分配）。侧聊不进会话目录的会话列表，历史只还原
   * 它自己的轮次；分叉时继承的排队消息与 Goal 清掉。
   */
  forkSideChat(sessionId: string): Promise<string>
  /** 手动压缩会话上下文，复用工具生命周期事件渲染 contextCompaction。 */
  streamCompact(session: Session, options?: ChatStreamOptions & { instructions?: string }): AsyncGenerator<ChatStreamEvent, void, void>
  /**
   * 流式发送：提交这条消息，并跟随宿主的这一段运行直到回到空闲。宿主停着的队列会先于这条消息运行，
   * 运行中追加的排队消息排在它之后，这些轮次都在同一段流里。
   */
  streamMessage(request: ChatMessageRequest, options?: ChatStreamOptions): AsyncGenerator<ChatStreamEvent, void, void>
  /**
   * 跟随会话不是界面发起的运行（如压缩结束后接着运行的排队消息），或接手被解绑的流：从交付位置补齐，直到回到空闲。
   */
  followSession(sessionId: string, options?: ChatStreamOptions): AsyncGenerator<ChatStreamEvent, void, void>
  /**
   * 会话运行中追加一条输入，由跟随这段运行的流显示。排队（queue）在当前这一轮之后单独成一轮；
   * 插话（steer）在当前这一轮的下一步之前交给模型。用会话当前的模型与权限，不另行设置。
   */
  submitFollowUp(request: ChatFollowUpRequest, mode: "queue" | "steer"): Promise<void>
  /** 会话有界面还没显示的运行：正在运行，界面的流结束之后又运行过，或有流被解绑时没有完整交出的轮次。 */
  hasUnseenRun(sessionId: string): boolean
  /** 会话在宿主上开始运行（从空闲转为运行）。 */
  onSessionRunning(handler: (sessionId: string) => void): UnlistenFn
  /** 订阅会话的宿主队列；订阅期间宿主保持这个会话打开。 */
  watchQueue(sessionId: string, handler: (queue: SessionQueue) => void): UnlistenFn
  /** 订阅会话当前的待办清单：模型最近一次写下的，下一轮开始时清空（空数组）。订阅期间宿主保持这个会话打开。 */
  watchTodos(sessionId: string, handler: (todos: ChatTodo[]) => void): UnlistenFn
  /**
   * 订阅会话里各轮的产出（改动记录、`present` 交付的文件）：先给出宿主窗口里已有的，再给出之后写下的。
   * 中断的轮次在轮次结束之后才写改动记录，那时实时跟随已经结束，靠这里补上。订阅期间宿主保持这个会话打开。
   */
  watchTurnOutputs(sessionId: string, handler: (turnId: string, output: TurnOutput) => void): UnlistenFn
  /** 删除队列里的一条，或把排队的一条转成插话（停着时直接发出）。宿主处理时已不在队列里则返回 false。 */
  updateQueuedPrompt(sessionId: string, itemId: string, action: "remove" | "steer"): Promise<boolean>
  /**
   * 会话正在宿主上运行时立即切换它的工作目录（worktree 交接完成后用，不等下一次发送）。
   * 会话不在宿主上运行时什么也不做：宿主也不会替它跑一轮，下一次发送前照常对齐。
   */
  switchWorkingDirectory(sessionId: string, cwd: string): Promise<void>
}

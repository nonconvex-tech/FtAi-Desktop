// 由 apps/rust-host/crates/ext 的扩展点表生成，不要手改：改表之后运行
// UPDATE_GENERATED=1 cargo test --manifest-path apps/rust-host/Cargo.toml -p ftai-ext

import type {} from 'cordis'
import type { ToolExecution, AgentRef, ModelRef, PreToolDecision, ToolErrorInfo, ToolResultData, ImageRef, Dimensions, ImageMediaType, ToolContent, UserContent, UserFile, FileRef, LocalFileRef, UserMessage, UserRole, JsonValue, ToolFailure, ToolSettled, PostExecuteDecision, AgentCreated, AgentSource, AssistantStream, StreamFrame, StreamOutcome, SessionEventNotice, AgentDisposed, AgentStatusChange, AgentStatus, AgentFailure, AgentErrorInfo, AgentInboxChange, AgentInboxClaimed, PreStep, PreStepDecision, AgentRequest, AgentRequestDecision, LlmCallConfig, AgentRequestError, RequestFailure, ProviderErrorDetails, RequestErrorAction, SystemPromptAssemble, PromptAssembly, AssembledContext, AssembledSection, ToolSchema, AssembleDecision, LlmStreamRequest, AssistantContent, SystemContent, RequestMessage, LlmPurpose, TurnStopping, FsIntent, FsTarget, FsFailure, FsWriteIntent, FsObserved, FsObservation, SessionActivityRequest, SessionActivityItem, SessionActivity, GoalChanged, GoalChange, GoalRef, GoalView, GoalActivation, GoalBlockReason, GoalPhase, GoalActivationChanged, GoalActivationState, CompactionSummaryError, CompactionSummaryFailure, SubagentRunInfo, SubagentRunEndInfo, AskUserQuestionRequestEvent, AskUserQuestionOption, AskUserQuestionIntent, AskUserQuestionItem, AskUserQuestionWait, AskUserQuestionDecision, AskUserQuestionAnswerItem, ApprovalRequestEvent, ApprovalAnswer, ToolRegistration, ToolRequest, ToolReply, ToolFilter, ToolGroupSpec, ToolModeQuery, ToolExecutionMode, ToolExecuteInput, ToolExecuted, PromptSectionSpec, PromptScope, PromptContextSpec, ToolProviderResult, RemoteParam, RemoteMethod, RemoteInvocation, PreparedSession, SessionLifecycle, MessageProjectionCall, AgentPresetRoster, AgentPresetRow, AgentPresetDefinition, StoredSession, StoredRead, CreateAgent, AgentOptions, ResumeAgent, InboxTarget, AgentCancelCause, CancelOptions, InboxState, MaintenanceSignal, DefaultModelSelection, FsResolved, FsFileType, FsInfo, FsWritten, FsWriteOperation, FsPathInfo, FsPathType, FsTextChunk, FsDirEntry, FsEditRequest, FsEditOutcome, FsWatchFrame, ImageAttachmentLimits, ImageUpload, ImageRequestTarget, RequestImageVersion, FileUpload, FileUploadFrame, RouteDeclaration, ModelApi, ModelCompat, CompletionsCompat, MaxTokensField, ResponsesCompat, ResponsesInstructions, ResponsesTools, ModelSpec, Verbosity, RetryPolicyConfig, BackoffConfig, RetryMode, RouteModelOptions, LlmImageRequestPricing, RouteCredentials, LlmProviderInfo, InputModality, LlmModelContext, LlmModelInfo, LlmModelReasoningInfo, LlmReasoningEffortInfo, LlmConfigurableProvider, LlmModelDiscoveryRequest, LlmDiscoveredModel, ResolvedRetryPolicy, BoundCall, PreparedCallInfo, LlmCallAdapterDefaults, GenerateRequest, ApprovalConfig, ApprovalPolicy, ApprovalOutcome, MessageFeedDeclaration, MessageFeedCall, Workspace, GoalCreateRequest, GoalEditRequest, CompactionRange, CompactionResult, CompactionTrigger, SubagentActivationRequest, SubagentDelivery, SubagentStartRequest, SubagentActivationFrame, SubagentResult, SubagentInterruptAuthority, SubagentCatalogEntry, SubagentDescendantEntry, JobDeclaration, JobControl, JobAppendOptions, JobChannel, JobOutcome, JobStatus, JobOutputInfo, JobView, JobRead, JobChunk, JobOutputRead, KillOutcome, JobEvent, JobSettleCause, AskUserQuestionAnswer, WebFetchRequest, WebFetchResult, WebFetchBody, WebSearchRequest, WebSearchResult, WebSearchSource, SkillInvocationPolicy, SkillResourceBase, SkillSummary, SkillCatalogSnapshot, SkillDefinition, SkillRegistration, CommandRegistration, CommandInputDescriptor, CommandRun, CommandResult, CommandDescriptor, CommandExecution, PermissionCatalog, PresetOption, SandboxMode, PresetSpec, SandboxPolicyRequest, SandboxExecutionPolicy, SandboxPolicy, ConfinedArgv, RunnerFailureRule, ShellCommandRequest, ShellExpiryPolicy, ShellCommandSpec, ShellFrame, ShellOutcome, ShellCollectedOutput, ShellFailure, ShellProcessRead, ShellProcessStatus, ShellSandboxInfo, FtshareAccessToken, ResolvedCredential, CredentialInfo, CredentialRecordInfo, CredentialRecordKind, CredentialRecordEntry, CredentialModifyFrame, CredentialUpdate, LoaderEntry } from '@ftai/plugin-host-api/generated'

export type FtaiRequest = { 
/**
 * HTTP 方法，缺省为 GET。
 */
method?: string, 
/**
 * 按 JSON 发送的请求体；与 `form` 二选一。
 */
body?: JsonValue, 
/**
 * 按 `multipart/form-data` 发送的请求体，字段按顺序；与 `body` 二选一。
 */
form?: Array<FtaiFormPart>, 
/**
 * 超时（毫秒），缺省 15 秒。
 */
timeoutMs?: number, 
/**
 * 不带登录头（公开接口；未登录时本来就不带）。
 */
anonymous?: boolean, };

export type FtaiFormPart = { "kind": "text", name: string, value: string, } | { "kind": "file", name: string, fileName: string, 
/**
 * 如 `image/png`。
 */
contentType: string, dataBase64: string, };

export type FtaiResponse = { status: number, body: string, 
/**
 * 响应头，名字小写、按收到的顺序（同名的可以有几条），值不是可见 ASCII 的略去；TS 一侧可直接交给 `new Headers()`。
 */
headers: Array<[string, string]>, };

export type FtaiTunnel = { port: number, 
/**
 * `host:port`，IPv6 带方括号。
 */
target: string, token: string, };

export type FtaiWorktree = { 
/**
 * worktree 的目录。
 */
path: string, branch: string, 
/**
 * 新分支的起点（如 `origin/main`）。
 */
baseBranch: string, 
/**
 * 仓库根；删除时按它定位。
 */
projectPath: string, headCommit: string, };

export type ArchivedMessages = { messages: Array<ArchivedMessage>, truncated: boolean, };

export type ArchivedMessage = { id: string, conversationId: string, conversation: string, 
/**
 * `direct` 或 `group`。
 */
conversationType: 'direct' | 'group', senderId: string, sender: string, 
/**
 * 发送时间，Unix 秒。
 */
sentAt: number, text: string, textTruncated: boolean, recalled: boolean, 
/**
 * 与我相关：单聊里别人发的，或群里提到我、提到所有人的。
 */
addressed: boolean, 
/**
 * 我自己发的。
 */
own: boolean, };

export type ArchivedConversation = { id: string, name: string, };

export type ReservedFeedIds = { ids: Array<string>, prefixes: Array<string>, };

export type MessageFeedEntry = { registration: number, id: string, 
/**
 * 能给出从某个时间读起的游标。
 */
rewindable: boolean, 
/**
 * 名字、选项、工具与提示等说明。
 */
info: unknown, };

/** 宿主的扩展点：名字 → 交互方式、载荷与结论。 */
export interface InternalHostPoints {
  /** 能力包装上、卸下、开关或第一次读完：按 `ftaiPacks.isEnabled` 重新取。只给一方插件。 */
  'ftai-packs/changed': { kind: 'observe'; input: null; output: void }
  /** 会话被永久删除：参数是删掉的会话 id（含它派生的子 agent 会话），日志目录与工作区登记都已清理。没有答复，不能否决。只给一方插件。 */
  'session/deleted': { kind: 'observe'; input: Array<string>; output: void }
  /** FtAi 的登录者变了（登录、换成另一位用户、退出）：参数是新的用户 id，退出时为 null。只给一方插件。 */
  'ftai-account/user-changed': { kind: 'observe'; input: string | null; output: void }
  /** FtAi 的登录主体变了（登录、退出、换人、换公司）：按 `currentUserId`、`currentUserInternal` 重新取。只给一方插件。 */
  'ftai-account/subject-changed': { kind: 'observe'; input: null; output: void }
}

/** 扩展点名 → 交互方式与 SDK 是否另包一层，运行时按它把监听转发给宿主。 */
export const INTERNAL_HOST_POINTS = {
  'ftai-packs/changed': { kind: 'observe', wrapped: false },
  'session/deleted': { kind: 'observe', wrapped: false },
  'ftai-account/user-changed': { kind: 'observe', wrapped: false },
  'ftai-account/subject-changed': { kind: 'observe', wrapped: false },
} as const satisfies { [Point in keyof InternalHostPoints]: { kind: InternalHostPoints[Point]['kind']; wrapped: boolean } }

/** 宿主的服务：服务名 → 方法名 → 交互方式、按位置的参数、结论与回调。 */
export interface InternalHostServices {
  /** FtAi 账号（0.12 写法里的 `ctx.ftaiAccount`）：以登录身份访问 FTAI 服务端的唯一出口，登录令牌不出宿主。只给一方插件。 */
  'ftaiAccount': {
    /** 当前登录的 FtAi 用户 id，未登录时为 null。宿主启动时先等保存的登录恢复完，不把「还没恢复」当成未登录。 */
    'currentUserId': { kind: 'call'; args: []; output: string | null }
    /** 当前登录主体是不是内部公司（内部员工）；未登录时为否。同 `currentUserId`，先等登录恢复完。 */
    'currentUserInternal': { kind: 'call'; args: []; output: boolean }
    /**
     * 向 FTAI 服务端发一个请求（`path` 以 `/` 开头）：登录时带登录头，未登录或 `anonymous` 时不带。状态码由调用方按各自的
     * 接口处理；服务端不可达或超时时失败。
     */
    'request': { kind: 'call'; args: [path: string, init: FtaiRequest]; output: FtaiResponse }
    /** 文档识别（OCR）用的模型；当前账号没有可用的识别模型时为 null。 */
    'ocrModel': { kind: 'call'; args: []; output: ModelRef | null }
  }
  /** 出网代理（0.12 写法里的 `ctx.ftaiNetwork`）：插件进程里自己握手的连接按设置页的代理出网。只给一方插件。 */
  'ftaiNetwork': {
    /** 到 `url`（`ws:`、`wss:`、`http:`、`https:`）按当前设置该走代理时给出本机隧道代理的票，直连时为 null（插件自己连）。 */
    'tunnel': { kind: 'call'; args: [url: string]; output: FtaiTunnel | null }
  }
  /** 导出会话日志（0.12 的 `session-log-export` 包），换掉自己起的会话标题，与删掉自己建的会话。只给一方插件。 */
  'sessionLog': {
    /** 会话日志的规范 JSONL 正文（会话头与事件各一行，同 0.12 的会话导出），从磁盘现读；没有这个会话时为 null。 */
    'read': { kind: 'call'; args: [sessionId: string]; output: string | null }
    /**
     * 会话此刻的标题还是 `expected` 时换成 `title`，返回换了没有：插件给自己建的会话换标题，用户改过的不覆盖。没有这个会话时
     * 为 false；`title` 规整后没有可见字符时报 `session/title-invalid`。
     */
    'retitle': { kind: 'call'; args: [sessionId: string, expected: string, title: string]; output: boolean }
    /** 永久删除插件自己建的会话，先停下它的工作（同界面的删除，会发 `session/deleted`）。没有这个会话时直接返回。 */
    'delete': { kind: 'call'; args: [sessionId: string]; output: void }
  }
  /**
   * 插件登记的 MCP 服务器（0.12 写法里的 `ctx.ftaiMcp.provideServer`），如经 FtAi 后端转发、要带登录身份的 MCP。
   * 只给一方插件。登记归属于调用方插件（用户对它的审批按插件名存），只能调自己登记的服务器。
   */
  'ftaiMcp': {
    /**
     * 登记一个服务器，校验同 `mcp.json` 里的服务器；同一插件下名字不能重复。配置只在内存里，请求头里可以放令牌。
     * 模型看到的工具名是 `mcp__<名字>__<工具>`，开放哪些由配置的 `enabled_tools` / `disabled_tools` 决定。要换配置就
     * 撤销再登记；撤销登记即停掉服务器。
     */
    'provideServer': { kind: 'register'; args: [name: string, config: JsonValue]; output: void }
    /**
     * 登记一个经 FTAI 服务端转发的服务器：地址是 FTAI 服务端地址接上 `path`（以 `/` 开头），宿主按登记时的登录身份带上
     * 登录头，令牌不出宿主；配置里不写 `url`。没登录时失败（`ftai-account/signed-out`）。换人或退出
     * （`ftai-account/user-changed`）后要撤销再登记。其余同 `provideServer`。
     */
    'provideFtaiServer': { kind: 'register'; args: [name: string, path: string, config: JsonValue]; output: void }
    /**
     * 直接调本插件登记的服务器的工具：不经审批、不进对话，不受开放给模型的工具名单限制；服务器还在首次连接时先等它结束。
     * 结论是 MCP 的 CallToolResult（`isError` 原样交回）。没有这项登记或没连上时失败（`ftai-mcp/server-unavailable`）。
     */
    'callProvidedTool': { kind: 'call'; args: [name: string, tool: string, args: JsonValue]; output: JsonValue }
  }
  /** 应用托管的 worktree（同界面的 `ftaiWorktree.*`，建在宿主数据目录的 `worktrees` 下）。只给一方插件。 */
  'ftaiWorktrees': {
    /**
     * 在 `projectPath` 所在仓库上建一个托管 worktree 与新分支 `branch`，起点是仓库的默认分支（`origin/HEAD`，没有时依次找
     * origin/main、origin/master、main、master、trunk；都没有时用当前提交）。不联网。分支已存在报
     * `ftai-worktree/branch-exists`，分支名不合法报 `ftai-worktree/branch-invalid`，其余失败报 `ftai-worktree/create-failed`。
     */
    'create': { kind: 'call'; args: [projectPath: string, branch: string]; output: FtaiWorktree }
    /**
     * 删掉托管 worktree 与它的分支；`force` 时有未提交改动也删。有改动又没给 `force` 报 `ftai-worktree/dirty`，其余失败报
     * `ftai-worktree/remove-failed`。
     */
    'remove': { kind: 'call'; args: [projectPath: string, worktreePath: string, branch: string, force: boolean]; output: void }
  }
  /** 服务端配置中心按账号下发的模型，配置值与新会话的默认模型同一写法。只给一方插件。 */
  'ftaiConfiguredModels': {
    /**
     * 配置项 `key` 给当前账号所用路由的模型：FTAI 路由取 `external_model_id`，其余路由由接管该账号的扩展解析。
     * 没登录、拉取失败、没有这项或留空，或者那个模型不在这条路由当前的清单里时为 null。每次现取，不缓存。
     */
    'get': { kind: 'call'; args: [key: string]; output: ModelRef | null }
  }
  /** 本机聊天归档（只读）。宿主只声明接口：由读本机聊天记录的插件在归档可读时提供，没有提供方时不可用。只给一方插件。 */
  'ftaiMessageArchive': {
    /**
     * 发送时间不早于 `since`（Unix 秒）的消息：与我相关的、我自己发的，以及 `groups`（会话 id）里的全部消息，按发送时间
     * 从早到晚，一次最多 200 条。还认不出本人时报 `me-unknown`，没有归档时报 `archive-empty`，无权读时报 `forbidden`，
     * 其余读不出报 `archive-unreadable`。
     */
    'messagesSince': { kind: 'call'; args: [since: number, groups: Array<string>]; output: ArchivedMessages }
    /** 归档里的群（不含单聊），最近有消息的在前。错误码同 `messagesSince`。 */
    'conversations': { kind: 'call'; args: []; output: Array<ArchivedConversation> }
  }
  /**
   * 本机个人聊天归档（只读），方法、类型与错误码都同 `ftaiMessageArchive`。一个服务名同时只能有一个提供方，个人聊天与工作聊天的
   * 归档可能同时在，所以各用一个名字。没有提供方时不可用。只给一方插件。
   */
  'ftaiPersonalMessageArchive': {
    /** 同 `ftaiMessageArchive.messagesSince`。 */
    'messagesSince': { kind: 'call'; args: [since: number, groups: Array<string>]; output: ArchivedMessages }
    /** 同 `ftaiMessageArchive.conversations`。 */
    'conversations': { kind: 'call'; args: []; output: Array<ArchivedConversation> }
  }
  /** 收消息来源。只给一方插件。 */
  'messageFeedRegistry': {
    /** 开始收来源：`messageFeeds` 随这项注册提供、撤销，同时只能有一处在收。先收到一次当前的全部来源，之后每次增减再收到一次。 */
    'open': { kind: 'register'; args: [reserved: ReservedFeedIds]; output: void; callback: { input: Array<MessageFeedEntry>; output: void } }
    /** 让来源读一轮，结论是来源给的，形状不保证。来源已撤销时报 `message-feeds/gone`，5 分钟没有答复时报 `message-feeds/timeout`。 */
    'poll': { kind: 'call'; args: [feed: number, cursor: JsonValue, options: { [key in string]: Array<string> }]; output: JsonValue }
    /** 从时间 `at`（毫秒）读起的游标，30 秒没有答复时报 `message-feeds/timeout`。 */
    'since': { kind: 'call'; args: [feed: number, at: number]; output: JsonValue }
    /** 选项 `key` 的候选，超时同 `since`。 */
    'choices': { kind: 'call'; args: [feed: number, key: string]; output: JsonValue }
  }
  /** 能力包（0.12 写法里的 `ctx.ftaiPacks`）。只给一方插件。 */
  'ftaiPacks': {
    /** 这个能力包开着（同 0.12 只看开关、不看装没装）。还没读过能力包时为否，第一次读完会发 `ftai-packs/changed`。 */
    'isEnabled': { kind: 'call'; args: [id: string]; output: boolean }
  }
}

/** 服务名 → SDK 是否另包一层、各方法的交互方式；运行时据此建代理与路由。 */
export const INTERNAL_HOST_SERVICES = {
  'ftaiAccount': { wrapped: false, methods: { 'currentUserId': 'call', 'currentUserInternal': 'call', 'request': 'call', 'ocrModel': 'call' } },
  'ftaiNetwork': { wrapped: false, methods: { 'tunnel': 'call' } },
  'sessionLog': { wrapped: false, methods: { 'read': 'call', 'retitle': 'call', 'delete': 'call' } },
  'ftaiMcp': { wrapped: false, methods: { 'provideServer': 'register', 'provideFtaiServer': 'register', 'callProvidedTool': 'call' } },
  'ftaiWorktrees': { wrapped: false, methods: { 'create': 'call', 'remove': 'call' } },
  'ftaiConfiguredModels': { wrapped: false, methods: { 'get': 'call' } },
  'ftaiMessageArchive': { wrapped: false, methods: { 'messagesSince': 'call', 'conversations': 'call' } },
  'ftaiPersonalMessageArchive': { wrapped: false, methods: { 'messagesSince': 'call', 'conversations': 'call' } },
  'messageFeedRegistry': { wrapped: false, methods: { 'open': 'register', 'poll': 'call', 'since': 'call', 'choices': 'call' } },
  'ftaiPacks': { wrapped: false, methods: { 'isEnabled': 'call' } },
} as const satisfies {
  [Service in keyof InternalHostServices]: {
    wrapped: boolean
    methods: { [Method in keyof InternalHostServices[Service]]: InternalHostServices[Service][Method] extends { kind: infer Kind } ? Kind : never }
  }
}

/** FtAi 账号（0.12 写法里的 `ctx.ftaiAccount`）：以登录身份访问 FTAI 服务端的唯一出口，登录令牌不出宿主。只给一方插件。 */
export interface FtaiAccountApi {
  /** 当前登录的 FtAi 用户 id，未登录时为 null。宿主启动时先等保存的登录恢复完，不把「还没恢复」当成未登录。 */
  currentUserId(signal?: AbortSignal): Promise<string | null>
  /** 当前登录主体是不是内部公司（内部员工）；未登录时为否。同 `currentUserId`，先等登录恢复完。 */
  currentUserInternal(signal?: AbortSignal): Promise<boolean>
  /**
   * 向 FTAI 服务端发一个请求（`path` 以 `/` 开头）：登录时带登录头，未登录或 `anonymous` 时不带。状态码由调用方按各自的
   * 接口处理；服务端不可达或超时时失败。
   */
  request(path: string, init: FtaiRequest, signal?: AbortSignal): Promise<FtaiResponse>
  /** 文档识别（OCR）用的模型；当前账号没有可用的识别模型时为 null。 */
  ocrModel(signal?: AbortSignal): Promise<ModelRef | null>
}

/** 出网代理（0.12 写法里的 `ctx.ftaiNetwork`）：插件进程里自己握手的连接按设置页的代理出网。只给一方插件。 */
export interface FtaiNetworkApi {
  /** 到 `url`（`ws:`、`wss:`、`http:`、`https:`）按当前设置该走代理时给出本机隧道代理的票，直连时为 null（插件自己连）。 */
  tunnel(url: string, signal?: AbortSignal): Promise<FtaiTunnel | null>
}

/** 导出会话日志（0.12 的 `session-log-export` 包），换掉自己起的会话标题，与删掉自己建的会话。只给一方插件。 */
export interface SessionLogApi {
  /** 会话日志的规范 JSONL 正文（会话头与事件各一行，同 0.12 的会话导出），从磁盘现读；没有这个会话时为 null。 */
  read(sessionId: string, signal?: AbortSignal): Promise<string | null>
  /**
   * 会话此刻的标题还是 `expected` 时换成 `title`，返回换了没有：插件给自己建的会话换标题，用户改过的不覆盖。没有这个会话时
   * 为 false；`title` 规整后没有可见字符时报 `session/title-invalid`。
   */
  retitle(sessionId: string, expected: string, title: string, signal?: AbortSignal): Promise<boolean>
  /** 永久删除插件自己建的会话，先停下它的工作（同界面的删除，会发 `session/deleted`）。没有这个会话时直接返回。 */
  delete(sessionId: string, signal?: AbortSignal): Promise<void>
}

/**
 * 插件登记的 MCP 服务器（0.12 写法里的 `ctx.ftaiMcp.provideServer`），如经 FtAi 后端转发、要带登录身份的 MCP。
 * 只给一方插件。登记归属于调用方插件（用户对它的审批按插件名存），只能调自己登记的服务器。
 */
export interface FtaiMcpApi {
  /**
   * 登记一个服务器，校验同 `mcp.json` 里的服务器；同一插件下名字不能重复。配置只在内存里，请求头里可以放令牌。
   * 模型看到的工具名是 `mcp__<名字>__<工具>`，开放哪些由配置的 `enabled_tools` / `disabled_tools` 决定。要换配置就
   * 撤销再登记；撤销登记即停掉服务器。
   */
  provideServer(name: string, config: JsonValue): () => void
  /**
   * 登记一个经 FTAI 服务端转发的服务器：地址是 FTAI 服务端地址接上 `path`（以 `/` 开头），宿主按登记时的登录身份带上
   * 登录头，令牌不出宿主；配置里不写 `url`。没登录时失败（`ftai-account/signed-out`）。换人或退出
   * （`ftai-account/user-changed`）后要撤销再登记。其余同 `provideServer`。
   */
  provideFtaiServer(name: string, path: string, config: JsonValue): () => void
  /**
   * 直接调本插件登记的服务器的工具：不经审批、不进对话，不受开放给模型的工具名单限制；服务器还在首次连接时先等它结束。
   * 结论是 MCP 的 CallToolResult（`isError` 原样交回）。没有这项登记或没连上时失败（`ftai-mcp/server-unavailable`）。
   */
  callProvidedTool(name: string, tool: string, args: JsonValue, signal?: AbortSignal): Promise<JsonValue>
}

/** 应用托管的 worktree（同界面的 `ftaiWorktree.*`，建在宿主数据目录的 `worktrees` 下）。只给一方插件。 */
export interface FtaiWorktreesApi {
  /**
   * 在 `projectPath` 所在仓库上建一个托管 worktree 与新分支 `branch`，起点是仓库的默认分支（`origin/HEAD`，没有时依次找
   * origin/main、origin/master、main、master、trunk；都没有时用当前提交）。不联网。分支已存在报
   * `ftai-worktree/branch-exists`，分支名不合法报 `ftai-worktree/branch-invalid`，其余失败报 `ftai-worktree/create-failed`。
   */
  create(projectPath: string, branch: string, signal?: AbortSignal): Promise<FtaiWorktree>
  /**
   * 删掉托管 worktree 与它的分支；`force` 时有未提交改动也删。有改动又没给 `force` 报 `ftai-worktree/dirty`，其余失败报
   * `ftai-worktree/remove-failed`。
   */
  remove(projectPath: string, worktreePath: string, branch: string, force: boolean, signal?: AbortSignal): Promise<void>
}

/** 服务端配置中心按账号下发的模型，配置值与新会话的默认模型同一写法。只给一方插件。 */
export interface FtaiConfiguredModelsApi {
  /**
   * 配置项 `key` 给当前账号所用路由的模型：FTAI 路由取 `external_model_id`，其余路由由接管该账号的扩展解析。
   * 没登录、拉取失败、没有这项或留空，或者那个模型不在这条路由当前的清单里时为 null。每次现取，不缓存。
   */
  get(key: string, signal?: AbortSignal): Promise<ModelRef | null>
}

/** 本机聊天归档（只读）。宿主只声明接口：由读本机聊天记录的插件在归档可读时提供，没有提供方时不可用。只给一方插件。 */
export interface FtaiMessageArchiveApi {
  /**
   * 发送时间不早于 `since`（Unix 秒）的消息：与我相关的、我自己发的，以及 `groups`（会话 id）里的全部消息，按发送时间
   * 从早到晚，一次最多 200 条。还认不出本人时报 `me-unknown`，没有归档时报 `archive-empty`，无权读时报 `forbidden`，
   * 其余读不出报 `archive-unreadable`。
   */
  messagesSince(since: number, groups: Array<string>, signal?: AbortSignal): Promise<ArchivedMessages>
  /** 归档里的群（不含单聊），最近有消息的在前。错误码同 `messagesSince`。 */
  conversations(signal?: AbortSignal): Promise<Array<ArchivedConversation>>
}

/**
 * 本机个人聊天归档（只读），方法、类型与错误码都同 `ftaiMessageArchive`。一个服务名同时只能有一个提供方，个人聊天与工作聊天的
 * 归档可能同时在，所以各用一个名字。没有提供方时不可用。只给一方插件。
 */
export interface FtaiPersonalMessageArchiveApi {
  /** 同 `ftaiMessageArchive.messagesSince`。 */
  messagesSince(since: number, groups: Array<string>, signal?: AbortSignal): Promise<ArchivedMessages>
  /** 同 `ftaiMessageArchive.conversations`。 */
  conversations(signal?: AbortSignal): Promise<Array<ArchivedConversation>>
}

/** 收消息来源。只给一方插件。 */
export interface MessageFeedRegistryApi {
  /** 开始收来源：`messageFeeds` 随这项注册提供、撤销，同时只能有一处在收。先收到一次当前的全部来源，之后每次增减再收到一次。 */
  open(reserved: ReservedFeedIds, callback: (input: Array<MessageFeedEntry>) => void | Promise<void>): () => void
  /** 让来源读一轮，结论是来源给的，形状不保证。来源已撤销时报 `message-feeds/gone`，5 分钟没有答复时报 `message-feeds/timeout`。 */
  poll(feed: number, cursor: JsonValue, options: { [key in string]: Array<string> }, signal?: AbortSignal): Promise<JsonValue>
  /** 从时间 `at`（毫秒）读起的游标，30 秒没有答复时报 `message-feeds/timeout`。 */
  since(feed: number, at: number, signal?: AbortSignal): Promise<JsonValue>
  /** 选项 `key` 的候选，超时同 `since`。 */
  choices(feed: number, key: string, signal?: AbortSignal): Promise<JsonValue>
}

/** 能力包（0.12 写法里的 `ctx.ftaiPacks`）。只给一方插件。 */
export interface FtaiPacksApi {
  /** 这个能力包开着（同 0.12 只看开关、不看装没装）。还没读过能力包时为否，第一次读完会发 `ftai-packs/changed`。 */
  isEnabled(id: string, signal?: AbortSignal): Promise<boolean>
}

declare module 'cordis' {
  interface Context {
    /** FtAi 账号（0.12 写法里的 `ctx.ftaiAccount`）：以登录身份访问 FTAI 服务端的唯一出口，登录令牌不出宿主。只给一方插件。 */
    ftaiAccount: FtaiAccountApi
    /** 出网代理（0.12 写法里的 `ctx.ftaiNetwork`）：插件进程里自己握手的连接按设置页的代理出网。只给一方插件。 */
    ftaiNetwork: FtaiNetworkApi
    /** 导出会话日志（0.12 的 `session-log-export` 包），换掉自己起的会话标题，与删掉自己建的会话。只给一方插件。 */
    sessionLog: SessionLogApi
    /**
     * 插件登记的 MCP 服务器（0.12 写法里的 `ctx.ftaiMcp.provideServer`），如经 FtAi 后端转发、要带登录身份的 MCP。
     * 只给一方插件。登记归属于调用方插件（用户对它的审批按插件名存），只能调自己登记的服务器。
     */
    ftaiMcp: FtaiMcpApi
    /** 应用托管的 worktree（同界面的 `ftaiWorktree.*`，建在宿主数据目录的 `worktrees` 下）。只给一方插件。 */
    ftaiWorktrees: FtaiWorktreesApi
    /** 服务端配置中心按账号下发的模型，配置值与新会话的默认模型同一写法。只给一方插件。 */
    ftaiConfiguredModels: FtaiConfiguredModelsApi
    /** 本机聊天归档（只读）。宿主只声明接口：由读本机聊天记录的插件在归档可读时提供，没有提供方时不可用。只给一方插件。 */
    ftaiMessageArchive: FtaiMessageArchiveApi
    /**
     * 本机个人聊天归档（只读），方法、类型与错误码都同 `ftaiMessageArchive`。一个服务名同时只能有一个提供方，个人聊天与工作聊天的
     * 归档可能同时在，所以各用一个名字。没有提供方时不可用。只给一方插件。
     */
    ftaiPersonalMessageArchive: FtaiPersonalMessageArchiveApi
    /** 收消息来源。只给一方插件。 */
    messageFeedRegistry: MessageFeedRegistryApi
    /** 能力包（0.12 写法里的 `ctx.ftaiPacks`）。只给一方插件。 */
    ftaiPacks: FtaiPacksApi
  }
  interface Events {
    /** 能力包装上、卸下、开关或第一次读完：按 `ftaiPacks.isEnabled` 重新取。只给一方插件。 */
    'ftai-packs/changed'(input: null): void
    /** 会话被永久删除：参数是删掉的会话 id（含它派生的子 agent 会话），日志目录与工作区登记都已清理。没有答复，不能否决。只给一方插件。 */
    'session/deleted'(input: Array<string>): void
    /** FtAi 的登录者变了（登录、换成另一位用户、退出）：参数是新的用户 id，退出时为 null。只给一方插件。 */
    'ftai-account/user-changed'(input: string | null): void
    /** FtAi 的登录主体变了（登录、退出、换人、换公司）：按 `currentUserId`、`currentUserInternal` 重新取。只给一方插件。 */
    'ftai-account/subject-changed'(input: null): void
  }
}

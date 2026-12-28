// 由 apps/rust-host/crates/ext 的扩展点表生成，不要手改：改表之后运行
// UPDATE_GENERATED=1 cargo test --manifest-path apps/rust-host/Cargo.toml -p ftai-ext

import type {} from 'cordis'
export type ToolExecution = { token: string, callId: string, 
/**
 * 所在调用树的根调用：嵌套调用（工具体里经 `tools.execute` 发起并带上的）才有，根调用没有，等于 `callId`。
 */
rootCallId?: string, name: string, 
/**
 * 模型给的参数原文（JSON 字符串）。
 */
arguments: string, agent: AgentRef, 
/**
 * 发起这次调用的那一步实际用的模型（代替 0.12 插件读的 `agent.session.requestHeader().config`）；子 agent 里是子
 * agent 自己的。不是模型发起的调用没有。
 */
model?: ModelRef, };

export type AgentRef = { 
/**
 * agent 的 id，也是它的会话 id。
 */
id: string, 
/**
 * 会话的工作目录。
 */
cwd?: string, };

export type ModelRef = { provider: string, model: string, };

export type PreToolDecision = { "kind": "allow" } | { "kind": "deny", reason: string, info?: ToolErrorInfo, } | { "kind": "cancel" } | { "kind": "ask", reason?: string, 
/**
 * 给界面的多语言说明（`{ en, zh, … }`，`en` 必有），不落盘。形状不对时当作没给。
 */
displayReason?: { readonly en: string; readonly [locale: string]: string }, };

export type ToolErrorInfo = { name: string, code: string, };

export type ToolResultData = { content: Array<ToolContent>, isError: boolean, error?: ToolFailure, 
/**
 * 记在 tool/result 上给界面用，模型看不到。
 */
meta?: JsonValue, 
/**
 * 随结果交给模型的上下文：记下结果之后排进插话，下一步交给模型。
 */
additionalContexts?: Array<UserMessage>, 
/**
 * 这次调用成功后结束这一轮；失败的结果不看它。
 */
concludesTurn?: boolean, };

export type ImageRef = { attachmentId: string, mediaType: ImageMediaType, width: number, height: number, bytes: number, name?: string, 
/**
 * 规范化缩小过时，应用 EXIF 方向之后、缩小之前的尺寸。
 */
originalDimensions?: Dimensions, };

export type Dimensions = { width: number, height: number, };

export type ImageMediaType = "image/png" | "image/jpeg" | "image/webp" | "image/gif";

export type ToolContent = { "type": "text", text: string, } | { "type": "image", attachment: ImageRef, };

export type UserContent = { "type": "text", text: string, } | { "type": "image", attachment: ImageRef, } | { "type": "file", attachment: UserFile, };

export type UserFile = FileRef | LocalFileRef;

export type FileRef = { attachmentId: string, name: string, bytes: number, };

export type LocalFileRef = { path: string, name: string, bytes: number, };

export type UserMessage = { content: Array<UserContent>, 
/**
 * 消息来源，`kind` 必须是字符串（`user`、`schedule` 等，插件可以用自己的）。
 */
source: { kind: string } & Record<string, unknown>, role: UserRole, id: string, };

export type UserRole = "user";

export type JsonValue = number | string | boolean | Array<JsonValue> | { [key in string]: JsonValue } | null;

export type ToolFailure = { message: string, info?: ToolErrorInfo, };

export type ToolSettled = { exec: ToolExecution, result: ToolResultData, };

export type PostExecuteDecision = { "kind": "accept", content?: Array<ToolContent>, additionalContexts?: Array<UserMessage>, } | { "kind": "block", feedback: Array<ToolContent>, additionalContexts?: Array<UserMessage>, };

export type AgentCreated = { agent: AgentRef, source: AgentSource, };

export type AgentSource = "startup" | "resume";

export type AssistantStream = { agent: AgentRef, frame: StreamFrame, };

export type StreamFrame = { "type": "start", attemptId: string, 
/**
 * 模型调用的序号：这个宿主进程里单调递增，同一个 agent 后面的调用更大，不连续。
 */
revision: number, turn: number, step: number, } | { "type": "chunk", attemptId: string, revision: number, 
/**
 * 这次调用里的第几个 chunk，从 0 数。
 */
index: number, 
/**
 * Unix 毫秒。
 */
time: number, turn: number, step: number, 
/**
 * v4 的 `StreamChunk`（`text-delta`、`reasoning-delta`、`block-start` 等）。
 */
chunk: Record<string, unknown>, } | { "type": "end", attemptId: string, revision: number, 
/**
 * 这次调用发出的 chunk 帧数。
 */
index: number, outcome: StreamOutcome, };

export type StreamOutcome = { "kind": "committed", 
/**
 * `assistant/message` 或 `assistant/attempt`。
 */
eventType: string, seq: number, } | { "kind": "abandoned" };

export type SessionEventNotice = { sessionId: string, event: Record<string, unknown>, };

export type AgentDisposed = { agent: AgentRef, };

export type AgentStatusChange = { agent: AgentRef, status: AgentStatus, };

export type AgentStatus = "idle" | "running";

export type AgentFailure = { agent: AgentRef, turn: number, step: number, error: AgentErrorInfo, };

export type AgentErrorInfo = { message: string, code: string, };

export type AgentInboxChange = { agent: AgentRef, message: UserMessage, };

export type AgentInboxClaimed = { agent: AgentRef, message: UserMessage, turn: number, };

export type PreStep = { agent: AgentRef, turn: number, step: number, 
/**
 * 这一步认领的输入（v4 的 Message）。
 */
messages: Array<UserMessage>, };

export type PreStepDecision = { "kind": "enter", messages: Array<UserMessage>, } | { "kind": "reject" };

export type AgentRequest = { agent: AgentRef, turn: number, step: number, };

export type AgentRequestDecision = LlmCallConfig;

export type LlmCallConfig = { provider: string, model: string, reasoningEffort?: string, maxTokens?: number, temperature?: number, stop?: Array<string>, };

export type AgentRequestError = { agent: AgentRef, turn: number, step: number, provider: string, failure: RequestFailure, };

export type RequestFailure = { message: string, code: string, 
/**
 * 服务端的 HTTP 状态码。
 */
status?: number, providerError?: ProviderErrorDetails, providerRetryAfterMs?: number, };

export type ProviderErrorDetails = { code?: string, param?: string, requestId?: string, };

export type RequestErrorAction = { "kind": "retry" };

export type SystemPromptAssemble = { 
/**
 * 这次组装所属的 agent；显式组装不带 agent 时没有。
 */
agent?: AgentRef, assembly: PromptAssembly, };

export type PromptAssembly = { sections: Array<AssembledSection>, contexts: Array<AssembledContext>, tools: Array<ToolSchema>, variables: { [key in string]: string }, };

export type AssembledContext = { name: string, text: string, interpolate?: boolean, };

export type AssembledSection = { name: string, text: string, interpolate?: boolean, };

export type ToolSchema = { name: string, description: string, parameters: Record<string, unknown>, };

export type AssembleDecision = PromptAssembly;

export type LlmStreamRequest = { provider: string, model: string, messages: Array<RequestMessage>, system?: string, tools?: Array<ToolSchema>, temperature?: number, maxTokens?: number, stop?: Array<string>, reasoningEffort?: string, sessionId?: string, purpose?: LlmPurpose, 
/**
 * Agent 回路组装的请求（0.12 的 `isAgentLoopRequest`）：内容由会话日志决定。
 */
agentLoop?: boolean, };

export type AssistantContent = { "type": "text", text: string, } | { "type": "reasoning", text: string, } | { "type": "tool-call", id: string, name: string, arguments: string, };

export type SystemContent = { "type": "text", text: string, };

export type RequestMessage = { "role": "system", content: Array<SystemContent>, } | { "role": "user", content: Array<UserContent>, } | { "role": "assistant", content: Array<AssistantContent>, 
/**
 * 回复的来源（`kind`、`provider`、`model`）与重放状态（`replayState`，`finish` 块给的），原样带回才能原样写回推理与签名。
 */
source?: { kind: 'model'; provider: string; model: string; replayState?: unknown }, } | { "role": "tool", toolCallId: string, content: Array<ToolContent>, isError?: boolean, };

export type LlmPurpose = "compaction" | "session-title";

export type TurnStopping = { agent: AgentRef, turn: number, };

export type FsIntent = { target: FsTarget, execution?: ToolExecution, };

export type FsTarget = { targetKey: string, displayPath: string, };

export type FsFailure = { code: string, message: string, };

export type FsWriteIntent = { "kind": "createIfAbsent" } | { "kind": "replaceIfVersion", version: string, };

export type FsObserved = { target: FsTarget, observation: FsObservation, execution?: ToolExecution, };

export type FsObservation = { "kind": "present", version: string, } | { "kind": "absent" };

export type SessionActivityRequest = { sessionId: string, };

export type SessionActivityItem = { id: string, label?: string, };

export type SessionActivity = { kind: string, items?: Array<SessionActivityItem>, };

export type GoalChanged = { sessionId: string, change: GoalChange, };

export type GoalChange = { operation: 'create' | 'edit' | 'pause' | 'resume' | 'complete' | 'block' | 'clear', 
/**
 * 变更后的修订；清除时是比清除的那个修订大一的标记。
 */
ref: GoalRef, 
/**
 * 变更后的 Goal；清除时没有。
 */
goal?: GoalView, };

export type GoalRef = { id: string, revision: number, };

export type GoalView = { roundsStarted: number, createdAt: number, updatedAt: number, activation: GoalActivation, id: string, revision: number, objective: string, phase: GoalPhase, 
/**
 * 只在受阻时有。
 */
blockedReason?: GoalBlockReason, maxGoalRounds: number, };

export type GoalActivation = "armed" | "disarmed";

export type GoalBlockReason = { code: string, message: string, };

export type GoalPhase = "active" | "paused" | "blocked" | "complete";

export type GoalActivationChanged = { sessionId: string, 
/**
 * 没有当前的 Goal 时没有。
 */
goal?: GoalActivationState, };

export type GoalActivationState = { id: string, revision: number, activation: GoalActivation, };

export type CompactionSummaryError = { sessionId: string, 
/**
 * 被压缩的消息事件，按请求里的顺序。
 */
sourceEventSeqs: Array<number>, error: CompactionSummaryFailure, };

export type CompactionSummaryFailure = { message: string, 
/**
 * 模型请求失败时的错误码（`LlmError` 的 `code`）；回复不能用（被截断、没有正文）时没有。
 */
code?: string, };

export type SubagentRunInfo = { 
/**
 * 与成对的 `subagent/end` 相同。
 */
runId: string, provider: string, 
/**
 * 子会话的 id。
 */
id: string, 
/**
 * 总是 true：宿主的提供者都在本进程里。
 */
local: boolean, };

export type SubagentRunEndInfo = { runId: string, provider: string, id: string, local: boolean, stopReason: 'completed' | 'aborted' | 'error' | 'max-tokens' | 'refusal', 
/**
 * 子 agent 最后的回复；没有时不给。
 */
lastAssistantMessage?: Array<AssistantContent>, };

export type AskUserQuestionRequestEvent = { questions: Array<AskUserQuestionItem>, 
/**
 * 提问所属的会话；不给时没有卡片可以显示，只有插件能回答。
 */
sessionId?: string, wait?: AskUserQuestionWait, };

export type AskUserQuestionOption = { label: string, description?: string, };

export type AskUserQuestionIntent = { "kind": "plan-review", approve: string, callId?: string, };

export type AskUserQuestionItem = { id: string, question: string, 
/**
 * 随问题显示的补充说明（Markdown）。
 */
detail?: string, header?: string, options?: Array<AskUserQuestionOption>, multiSelect?: boolean, intent?: AskUserQuestionIntent, };

export type AskUserQuestionWait = { callId: string, };

export type AskUserQuestionDecision = { "kind": "answered", answers: Array<AskUserQuestionAnswerItem>, } | { "kind": "dismissed" } | { "kind": "unavailable" };

export type AskUserQuestionAnswerItem = { id: string, selected: Array<string>, custom?: string, };

export type ApprovalRequestEvent = { sessionId: string, toolName: string, callId?: string, reason?: string, 
/**
 * 给界面的多语言说明（`{ en, zh, … }`），不落盘。
 */
displayReason?: { readonly en: string; readonly [locale: string]: string }, };

export type ApprovalAnswer = "allowed-once" | "rejected" | "cancelled" | "unavailable";

export type ToolRegistration = { 
/**
 * 只对这个 agent 生效（0.12 的 `agent.ctx.tools.register`）；不给时为全局。
 */
agent?: string, schema: ToolSchema, 
/**
 * 默认要用户审批（`tools/pre-execute` 的默认结论为 ask）。
 */
needsApproval: boolean, 
/**
 * 可以为这次调用申请更宽的沙箱模式，同核心的文件工具：宿主给参数表加上 `sandbox_permissions` 与 `justification`，
 * 执行之前经审批定下这一次的模式，`fs.writeBytes` 带着这次调用写入时按它围住。参数表里不能自带这两个参数。
 */
sandboxEscalation?: boolean, 
/**
 * 并发安全（0.12 的 `isConcurrencySafe`）：同一条回复里相邻的并发安全调用一起跑。只读、互相不影响的工具才给；
 * 不给时独占。
 */
concurrencySafe?: boolean, 
/**
 * 插件的 `isConcurrencySafe` 是函数：每次按参数问（`classify`），超时、崩溃或不是 true 都按独占。
 */
classify?: boolean, 
/**
 * 单个工具的超时（毫秒，0.12 的 `timeoutMs`）：到时丢掉执行，记作 `TOOL_TIMEOUT`，工具体的 `exec.signal` 随之触发。
 */
timeoutMs?: number, 
/**
 * 工具定义上有 `finalizeContent`：结果定下之前问一次（`finalize`）。
 */
finalizeContent?: boolean, 
/**
 * 工具定义上有 `presentCall`（`present-call`）。
 */
presentCall?: boolean, 
/**
 * 工具定义上有 `presentResult`（`present-result`）。
 */
presentResult?: boolean, 
/**
 * 按需加载：不进每一步的工具表，只在系统提示词的索引表里出现，模型经 `tool_search` 加载之后才拿到完整定义。不给时全局
 * 工具按需加载、只对某个 agent 生效的工具常驻；`false` 让全局工具常驻，只给模型需要主动想到、多数会话都用得上的工具。
 */
deferLoading?: boolean, };

export type ToolRequest = { "op": "execute", exec: ToolExecution, cwd: string, } | { "op": "finalize", exec: ToolExecution, result: ToolResultData, } | { "op": "classify", arguments: string, } | { "op": "present-call", arguments: string, } | { "op": "present-result", arguments: string, result: ToolResultData, };

export type ToolReply = ToolResultData | JsonValue;

export type ToolFilter = { allow?: Array<string>, deny?: Array<string>, };

export type ToolGroupSpec = { 
/**
 * 什么时候用这些工具：一行，进索引表，始终可见。
 */
purpose: string, 
/**
 * 这些工具的用法：有工具加载之后才接在索引表后面。
 */
instructions?: string, };

export type ToolModeQuery = { name: string, 
/**
 * 参数原文（JSON 字符串）。
 */
arguments: string, 
/**
 * 按这个 agent 看到的工具判定；不给时按全局的。
 */
agent?: string, };

export type ToolExecutionMode = { "kind": "parallel" } | { "kind": "exclusive" };

export type ToolExecuteInput = { callId: string, 
/**
 * 根调用的 id：嵌套调用传上层的值，根调用不传。
 */
rootCallId?: string, name: string, 
/**
 * 参数原文（JSON 字符串）。
 */
arguments: string, 
/**
 * 代表哪个 agent 执行：工具的可见范围、权限与沙箱都按它的会话算。
 */
agent: string, };

export type ToolExecuted = { token: string, result: ToolResultData, };

export type PromptSectionSpec = { name: string, order: number, text?: string, 
/**
 * 为 true 时替换文本里的 `{{变量}}`；不写时文本原样保留。
 */
interpolate?: boolean, 
/**
 * 这一段就是完整的系统提示：瀑布之后恢复为唯一的一段；同时生效的多于一段时这一步失败。
 */
complete?: boolean, };

export type PromptScope = { agent?: AgentRef, };

export type PromptContextSpec = { name: string, order: number, text?: string, 
/**
 * 为 true 时替换文本里的 `{{变量}}`；不写时文本原样保留。
 */
interpolate?: boolean, 
/**
 * 明确写 false 才是可选的段，才能被收起或被瀑布去掉；不写时不可收起。
 */
required?: boolean, };

export type ToolProviderResult = { schemas: Array<ToolSchema>, 
/**
 * 同 0.12 的写法收下；只用于校验 `toolOrder`，这里没有这项配置，不起作用。
 */
knownNames?: Array<string>, };

export type RemoteParam = { 
/**
 * 参数名，只用于报错。
 */
name: string, 
/**
 * 可选参数：界面不给或给 null 都算没给。
 */
optional: boolean, 
/**
 * 参数类型的 JSON Schema（type、oneOf、properties、required、items、enum、const 的子集，同工具参数的校验）。
 */
schema: JsonValue, };

export type RemoteMethod = { 
/**
 * 界面调用的方法名。
 */
name: string, 
/**
 * 流式方法（`@Remote({ mode: 'stream' })`）：逐条给出结果。
 */
stream: boolean, 
/**
 * 按位置的参数（不含宿主代传的最后一个 `signal`），由 `ftai-plugin-remote` 从参数类型生成。宿主调用前按它核对界面给的
 * 参数（同 0.12 网关的 `gateway/input-invalid`）；没有时不核对（插件的 remote 产物不是这样生成的）。
 */
params?: Array<RemoteParam>, };

export type RemoteInvocation = { method: string, 
/**
 * 按位置的参数（JSON）。
 */
args: Array<JsonValue>, };

export type PreparedSession = { id: string, createdAt: number, cwd: string, };

export type SessionLifecycle = { 
/**
 * 分叉继承来的事件数，没有继承时为 0。
 */
inheritedEventCount: number, 
/**
 * 这次进内存时带来的事件数（读进来的是整份日志，分叉的是种子）；之后的事件都是这个宿主进程写的。
 */
firstLiveSeq: number, 
/**
 * 这次进内存之后产生的第一个事件：新分叉的从它自己的继承标记算，读进来的同 `firstLiveSeq`。
 */
firstLifecycleSeq: number, };

export type MessageProjectionCall = { sessionId: string, 
/**
 * 要解释的事件（v4 的行）。
 */
event: Record<string, unknown>, 
/**
 * 这个事件之前的模型可见节点（事件的 seq），按顺序。
 */
nodes: Array<number>, 
/**
 * 这个事件之前的日志（v4 的行），日志原文，不含投影的改写。
 */
events: Array<JsonValue>, 
/**
 * `events` 第一个事件的 seq。
 */
baseSeq: number, 
/**
 * 之前的投影改写过的消息：节点的 seq 与改写后的消息。
 */
messages: Array<[number, JsonValue]>, };

export type AgentPresetRoster = { presets: Array<AgentPresetRow>, 
/**
 * 新会话不指定预设时用的：用户选的；它不在时是 `ftai`。
 */
defaultId: string, 
/**
 * 用户选的默认预设，不在名册里时也照样给出（界面据此提示「选的预设不在」）；没选过时没有。
 */
selectedDefault?: string, };

export type AgentPresetRow = { id: string, name?: string, description?: string, order?: number, 
/**
 * 新会话不指定预设时用它。
 */
isDefault: boolean, 
/**
 * 内置的 `ftai`：名字与说明由界面按语言给。
 */
builtin: boolean, 
/**
 * 注册它的插件；内置的没有。
 */
plugin?: string, };

export type AgentPresetDefinition = { id: string, 
/**
 * 显示的名字；不给时显示 id。
 */
name?: string, 
/**
 * 一句话说明这个预设做什么。
 */
description?: string, 
/**
 * 列表里的顺序，小的在前；不给时排在给了的后面，再按 id。
 */
order?: number, 
/**
 * 换掉身份段（顶层会话的；子 agent 照旧按委派给的身份）。回复语言规则不变。
 */
persona?: string, 
/**
 * 模型能看到哪些工具（同 `tools.restrict`）：不给时不收。
 */
tools?: ToolFilter, };

export type StoredSession = { 
/**
 * 完整的会话头（v4 的首行）。
 */
header: JsonValue, 
/**
 * 变更令牌：日志只追加，令牌相同就是日志没变。不透明，只比相等。
 */
revision: string, 
/**
 * 日志文件的字节数。
 */
sizeBytes: number, };

export type StoredRead = { 
/**
 * 读之前取的会话快照：令牌不比读到的内容新。
 */
session: StoredSession, 
/**
 * 分叉继承来的事件数，没有继承时为 0。
 */
inheritedEventCount: number, 
/**
 * 下一个事件的 seq，即日志此刻的长度。
 */
nextSeq: number, 
/**
 * 要的那一段事件（v4 的行，`sourceEventSeqs` 已展开）。
 */
events: Array<JsonValue>, };

export type CreateAgent = { 
/**
 * 不给时宿主生成。已有的会话 id 报 `agent/session-exists`。
 */
sessionId?: string, 
/**
 * 持有它的 agent；不给时是顶层 agent。
 */
parentAgent?: string, 
/**
 * 绝对路径；不给时用宿主的默认目录。
 */
cwd?: string, 
/**
 * 建在哪个工作区（界面的项目）里，同 `session.create` 的 `projectId`：目录取工作区的路径，建好即挂到它下面，会话出现在
 * 侧栏的这个项目里。不能与 `cwd` 同给，同给报 `invalid_params`；工作区不在报 `workspace/not-found`，不建会话。挂接失败
 * 时会话照常建好返回（留在项目之外），只记日志。要在别的目录里干活（如 worktree），建好后经 `workingDirectory.set`
 * 换目录：项目归属认的是会话建立时的目录，换目录不影响。
 */
workspaceId?: string, agentOptions?: AgentOptions, 
/**
 * 模型在这个会话（及它的子 agent 的会话）里跑的命令额外加的环境变量，插件放手（`dispose`）或插件进程退出时撤掉。只在
 * 内存里，不记进会话日志，宿主重启后要重新给。宿主自己设的 `FTAI_*` 以宿主的为准；不按名字过滤（宿主自己的环境里名字带
 * KEY、TOKEN 等的变量不交给命令，插件给的照给）。名字不能为空、不能含 `=`，名字与值都不能含 NUL，否则报 `invalid_params`。
 */
env?: { [key in string]: string }, 
/**
 * 列不列在用户的会话列表里（桌面端的侧栏、搜索与项目，手机上的列表），不给时列出。外部应用（`ftai app`）与一方插件能给
 * false，第三方插件给 false 报 `invalid_params`。宿主把它连同应用或插件名记进会话，从这个会话分叉出的会话沿用；外部应用的
 * 在桌面端打开时只读，一方插件的照常能对话（入口由插件自己的页面给）。
 */
listed?: boolean, 
/**
 * 新会话的 Agent 预设（0.12 的 `meta.agentPreset`），记进会话头；不给时用用户选的默认预设。没有这个预设时报
 * `agent-preset/not-found`。
 */
agentPreset?: string, 
/**
 * 新会话的标题，当作用户起的记下：之后不再自动生成，用户照样能改。外部应用（`ftai app`）与一方插件能给，第三方插件给时报
 * `invalid_params`；规整后没有可见字符时报 `session/title-invalid`。
 */
title?: string, };

export type AgentOptions = { provider?: string, model?: string, reasoningEffort?: string, maxTokens?: number, };

export type ResumeAgent = { 
/**
 * 不存在的会话 id 报 `agent/session-not-found`。
 */
resumeSessionId: string, parentAgent?: string, agentOptions?: AgentOptions, 
/**
 * 同 `CreateAgent` 的 `env`：给了就换掉之前给的，不给时沿用之前给的、还没撤掉的。
 */
env?: { [key in string]: string }, };

export type InboxTarget = "next-turn" | "next-step";

export type AgentCancelCause = { "kind": "user" } | { "kind": "parent" } | { "kind": "hook", reason: string, };

export type CancelOptions = { 
/**
 * 留着待处理的输入；不给时一并丢掉。
 */
keepInbox?: boolean, };

export type InboxState = { nextTurn: Array<UserMessage>, nextStep: Array<UserMessage>, };

export type MaintenanceSignal = "started" | "cancelled";

export type DefaultModelSelection = { provider: string, model: string, reasoningEffort?: string, };

export type FsResolved = { target: FsTarget, processPath: string, };

export type FsFileType = "file" | "directory" | "other";

export type FsInfo = { version: string, type: FsFileType, size: number, };

export type FsWritten = { operation: FsWriteOperation, version: string, };

export type FsWriteOperation = "create" | "update";

export type FsPathInfo = { version: string, type: FsPathType, size: number, };

export type FsPathType = "file" | "directory" | "symlink" | "other";

export type FsTextChunk = { text: string, nextOffset?: number, };

export type FsDirEntry = { name: string, type: FsFileType, target: FsTarget, version?: string, size?: number, };

export type FsEditRequest = { oldString: string, newString: string, replaceAll: boolean, };

export type FsEditOutcome = { version: string, before: string, after: string, };

export type FsWatchFrame = "ready" | "changed";

export type ImageAttachmentLimits = { maxImageBytes: number, maxImagesPerMessage: number, maxMessageImageBytes: number, maxImagePixels: number, maxImageDimension: number, mediaTypes: [ImageMediaType, ImageMediaType, ImageMediaType, ImageMediaType], };

export type ImageUpload = { data: string, mediaType: string, name?: string, };

export type ImageRequestTarget = { width: number, height: number, maxBytes: number, };

export type RequestImageVersion = { 
/**
 * 缓存的键，覆盖这次变换的全部输入。
 */
variantId: string, attachment: ImageRef, data: string, mediaType: ImageMediaType, bytes: number, width: number, height: number, hasAlpha: boolean, };

export type FileUpload = { data: string, name?: string, };

export type FileUploadFrame = { "kind": "started", upload: string, } | { "kind": "saved", file: FileRef, };

export type RouteDeclaration = { retryPolicy?: RetryPolicyConfig, 
/**
 * 按模型 id。
 */
modelOptions?: { [key in string]: RouteModelOptions }, provider: string, displayName: string, models: Array<ModelSpec>, };

export type ModelApi = "openai-completions" | "openai-responses" | "anthropic-messages" | "google-generative-ai";

export type ModelCompat = CompletionsCompat | ResponsesCompat;

export type CompletionsCompat = { 
/**
 * 推理模型的系统提示用 developer 角色；不支持时用 system。
 */
supportsDeveloperRole: boolean, 
/**
 * 请求体带 `store: false`。
 */
supportsStore: boolean, maxTokensField: MaxTokensField, 
/**
 * 推理强度放在请求体顶层的 `reasoning_effort`。
 */
supportsReasoningEffort: boolean, };

export type MaxTokensField = "max_tokens" | "max_completion_tokens";

export type ResponsesCompat = { instructions: ResponsesInstructions, tools: ResponsesTools, supportsMaxOutputTokens: boolean, supportsTemperature: boolean, };

export type ResponsesInstructions = "instructions" | "developer" | "system";

export type ResponsesTools = "function" | "namespace" | "additional_tools";

export type ModelSpec = { 
/**
 * 服务端的模型 id，原样放进请求体，也是会话记录的 model。
 */
id: string, 
/**
 * 模型选择器里的名字。
 */
name: string, api: ModelApi, contextWindow: number, 
/**
 * 模型的默认输出预算。调用方可以单独指定本次预算，服务端是否接受上限由协议能力决定。
 */
maxOutputTokens: number, 
/**
 * 可选的推理强度（界面的档位 id，原样发给服务端）；空表示不推理，请求不带推理参数。
 */
reasoningEfforts: Array<string>, defaultReasoningEffort?: string, 
/**
 * 接受图片输入。
 */
images: boolean, 
/**
 * 不进模型目录，只供插件按 id 请求（如文档识别用的模型）。
 */
hidden: boolean, 
/**
 * 压缩为输出预留 `max_output_tokens`：只有显式配置了输出上限的模型才预留（0.12 的模型信息此时才带 defaultMaxTokens），
 * 其余按不预留算触发压缩的阈值。
 */
reserveOutput: boolean, 
/**
 * 回复长度，只随两种 OpenAI 协议的请求发送。不写就不发，由服务端按自己的默认处理：不认识这个参数的服务会拒绝请求，
 * 所以由知道对方支持的注册方声明。
 */
verbosity?: Verbosity, 
/**
 * 只读取当前协议对应的设置；未声明时保留该协议原有的请求格式。
 */
compat?: ModelCompat, };

export type Verbosity = "low" | "medium" | "high";

export type RetryPolicyConfig = { mode: RetryMode, maxRetries?: number, retryableCodes?: Array<string>, backoff?: BackoffConfig, };

export type BackoffConfig = { initialDelayMs?: number, maxDelayMs?: number, jitterRatio?: number, };

export type RetryMode = "normal";

export type RouteModelOptions = { 
/**
 * 一句话说明，原样给 `listModels`、`resolveModelInfo`。
 */
description?: string, imagePricing?: LlmImageRequestPricing, };

export type LlmImageRequestPricing = { baseTokens: number, pixelsPerToken?: number, maxTokens?: number, };

export type RouteCredentials = { 
/**
 * 协议的根地址，请求发往 `{baseUrl}/chat/completions`、`{baseUrl}/responses`、`{baseUrl}/v1/messages` 或 `{baseUrl}/models/{model}:streamGenerateContent?alt=sse`。
 */
baseUrl: string, 
/**
 * OpenAI 的两种协议作为 `Authorization: Bearer` 发出，Anthropic Messages 作为 `x-api-key`，Google Gemini API 作为 `x-goog-api-key`；不给就不发。
 */
apiKey?: string, 
/**
 * 其余请求头。
 */
headers: { [key in string]: string }, };

export type LlmProviderInfo = { id: string, name: string, };

export type InputModality = "text" | "image";

export type LlmModelContext = { contextWindow: number, };

export type LlmModelInfo = { provider: string, id: string, name: string, inputModalities: Array<InputModality>, context: LlmModelContext, 
/**
 * 只在路由给模型显式配了输出上限时有（同 pi-ai 的 configuredMaxTokens）。
 */
defaultMaxTokens?: number, 
/**
 * 路由声明的一句话说明。
 */
description?: string, 
/**
 * 模型可选的推理档位；不推理的模型没有。
 */
reasoning?: LlmModelReasoningInfo, };

export type LlmModelReasoningInfo = { efforts: Array<LlmReasoningEffortInfo>, defaultEffort?: string, };

export type LlmReasoningEffortInfo = { id: string, name: string, };

export type LlmConfigurableProvider = { provider: string, displayName: string, 
/**
 * 配置这个 provider 的设置命名空间。
 */
settingsNs: string, 
/**
 * 从命名空间的根到这个 provider 配置的路径；整段都是时为空。
 */
settingsPath: Array<string>, 
/**
 * 这条路由是不是只因配置才存在（网关、自建服务）；注册方不区分时不给。
 */
declared?: boolean, 
/**
 * 配置的问题，给界面提示修复。
 */
error?: string, };

export type LlmModelDiscoveryRequest = { provider?: string, baseURL?: string, api?: string, apiKey?: string, };

export type LlmDiscoveredModel = { id: string, name?: string, contextWindow?: number, maxTokens?: number, inputModalities?: Array<InputModality>, };

export type ResolvedRetryPolicy = { mode: RetryMode, maxRetries: number, retryableCodes: Array<string>, initialDelayMs: number, maxDelayMs: number, jitterRatio: number, };

export type BoundCall = { id: string, model: LlmModelInfo, };

export type PreparedCallInfo = { config: LlmCallConfig, retryPolicy: ResolvedRetryPolicy, adapterDefaults: LlmCallAdapterDefaults, context: LlmModelContext, inputModalities: Array<InputModality>, };

export type LlmCallAdapterDefaults = { reasoningEffort?: boolean, maxTokens?: boolean, };

export type GenerateRequest = { provider: string, model: string, system?: string, messages: Array<RequestMessage>, 
/**
 * 输出上限；不给时用模型的，按上下文估算往下裁。
 */
maxTokens?: number, 
/**
 * 推理档位；不给时用模型的默认档位，不推理的模型不带。
 */
reasoningEffort?: string, 
/**
 * 会话 id：协议支持时作提示缓存的键。
 */
sessionId?: string, 
/**
 * 给模型的工具声明。
 */
tools?: Array<ToolSchema>, 
/**
 * 原样发给服务端，上游不接受时由上游报错。
 */
temperature?: number, 
/**
 * 停止词，不包括在输出里。Chat Completions 发给服务端；Responses 没有这个字段，宿主在流里截断并断开上游。
 */
stop?: Array<string>, 
/**
 * 现有路由不据此改请求；交给 `llm/stream` 的监听者与自带流式实现的适配器。
 */
purpose?: LlmPurpose, };

export type ApprovalConfig = { policy: ApprovalPolicy, };

export type ApprovalPolicy = "ask" | "never";

export type ApprovalOutcome = "allowed-once" | "rejected" | "cancelled" | "unavailable";

export type MessageFeedDeclaration = { id: string, 
/**
 * 能给出从某个时间读起的游标。
 */
rewindable: boolean, 
/**
 * 名字、选项、工具与提示等说明。
 */
info: unknown, };

export type MessageFeedCall = { "type": "poll", cursor: unknown, options: { [key in string]: Array<string> }, } | { "type": "since", at: number, } | { "type": "choices", key: string, };

export type Workspace = { id: string, path: string, title: string, sessionIds: Array<string>, createdAt: string, updatedAt: string, };

export type GoalCreateRequest = { objective: string, 
/**
 * 轮数上限，不给时用默认值。不是正的安全整数时报 `GOAL_INVALID_MAX_ROUNDS`。
 */
maxGoalRounds?: number, };

export type GoalEditRequest = { objective?: string, maxGoalRounds?: number, };

export type CompactionRange = { start: number, end: number, };

export type CompactionResult = { compactionId: string, sourceCommandId?: string, startSeq: number, summarySeq: number, endSeq: number, 
/**
 * 摘要的文本块。
 */
summary: Array<{ type: 'text'; text: string }>, shadowedRange: CompactionRange, 
/**
 * 被压缩的节点，按表层的顺序。
 */
shadowedSeqs: Array<number>, shadowedTokenCount: number, };

export type CompactionTrigger = "pressure" | "context-overflow";

export type SubagentActivationRequest = { 
/**
 * 提供者的名字：`spawn` 或 `fork`。
 */
provider: string, 
/**
 * 显示用的短标签，记在父会话的子 agent 清单里。
 */
label: string, 
/**
 * 指定子会话的 id；不给时生成一个，已有时报 `DUPLICATE_CHILD`。
 */
childId?: string, request: SubagentStartRequest, delivery: SubagentDelivery, };

export type SubagentDelivery = "parent" | "caller";

export type SubagentStartRequest = { 
/**
 * 父会话的 id。
 */
parent: string, 
/**
 * 交给子 agent 的内容。
 */
prompt: Array<UserContent>, 
/**
 * 子 agent 的起始目录；相对路径按父会话当前的目录解析，不给时沿用父会话当前的目录。
 */
cwd?: string, 
/**
 * 盖在父会话路由上的请求配置。
 */
agentOptions?: AgentOptions, 
/**
 * 子 agent 委派深度的上限，只能比宿主的上限更严。
 */
maxDepth?: number, 
/**
 * 子 agent 看得到的工具，只能在宿主收起的工具之外再收。
 */
toolFilter?: ToolFilter, 
/**
 * 替换这个子 agent 的身份段。
 */
persona?: string, };

export type SubagentActivationFrame = { "kind": "started", childId: string, messageId: string, runId: string, } | { "kind": "settled", result: SubagentResult, };

export type SubagentResult = { 
/**
 * 最后一条内容不为空的助手回复。
 */
output: Array<AssistantContent>, stopReason: 'completed' | 'aborted' | 'error' | 'max-tokens' | 'refusal', };

export type SubagentInterruptAuthority = { "kind": "user", parentSessionId: string, } | { "kind": "ancestor", agent: string, };

export type SubagentCatalogEntry = { id: string, createdAt: number, mode: string, label?: string, };

export type SubagentDescendantEntry = { "kind": "child", id: string, parentId: string, depth: number, mode: string, label?: string, activity: 'running' | 'inactive', hasChildren: boolean, } | { "kind": "diagnostic", id: string, parentId: string, depth: number, reason: 'corrupt' | 'unsupported' | 'unavailable', };

export type JobDeclaration = { kind: string, label: string, owner?: string, outputLimitBytes?: number, };

export type JobControl = { "kind": "started", id: string, } | { "kind": "cancel", reason?: string, };

export type JobAppendOptions = { channel?: JobChannel, gapBefore?: boolean, };

export type JobChannel = "stdout" | "stderr" | "log";

export type JobOutcome = { 
/**
 * 只取终态：完成、停下、失败。
 */
status: JobStatus, 
/**
 * 状态行里的原因（`exit code: 3`）。
 */
detail?: string, 
/**
 * 结果是一个值而不是一条流的任务（如工作流的结果）：结束后第一次消费式读取时交出，只交一次。
 */
result?: string, };

export type JobStatus = "running" | "stopping" | "completed" | "killed" | "failed";

export type JobOutputInfo = { 
/**
 * 下一段的起始偏移。
 */
total: number, 
/**
 * 最早留着的字节；大于 0 说明开头被丢过。
 */
earliest: number, spillPaths?: Array<string>, };

export type JobView = { 
/**
 * 注册表给的 id（`<kind>-N`）。
 */
id: string, kind: string, label: string, 
/**
 * 归属的会话；没有时任何调用方都看得到。
 */
owner?: string, 
/**
 * 交给模型的一次读取与结束通知的字节上限。
 */
outputLimitBytes?: number, status: JobStatus, 
/**
 * 生产方当前的进度行（`3/10`）；结束时清掉。
 */
progress?: string, detail?: string, startedAt: number, finishedAt?: number, output: JobOutputInfo, };

export type JobRead = { chunks: Array<JobChunk>, 
/**
 * 上次读到的位置已滑出环，这些段之前有字节丢了。
 */
lossy: boolean, 
/**
 * 生产方的结果，结束后第一次读取时交出。
 */
result?: string, job: JobView, };

export type JobChunk = { at: number, text: string, channel?: JobChannel, gapBefore?: boolean, };

export type JobOutputRead = { chunks: Array<JobChunk>, 
/**
 * 下次从哪里接着读（环当前的 `total`）。
 */
next: number, 
/**
 * `from` 早于最早留着的字节，这些段之前有字节丢了。
 */
lossy: boolean, };

export type KillOutcome = "requested" | "already-finished";

export type JobEvent = { "type": "registered", job: JobView, } | { "type": "progress", job: JobView, } | { "type": "stopping", job: JobView, } | { "type": "removed", job: JobView, } | { "type": "settled", job: JobView, cause: JobSettleCause, awaited: boolean, } | { "type": "output", id: string, owner?: string, total: number, };

export type JobSettleCause = "producer" | "kill" | "teardown";

export type AskUserQuestionAnswer = { answers: Array<AskUserQuestionAnswerItem>, };

export type WebFetchRequest = { url: string, };

export type WebFetchResult = { 
/**
 * 最后一跳的地址。
 */
url: string, statusCode: number, body: WebFetchBody, 
/**
 * 正文被上限截断过。
 */
truncated: boolean, };

export type WebFetchBody = { "kind": "html", content: string, } | { "kind": "text", content: string, };

export type WebSearchRequest = { query: string, 
/**
 * 来源条数的上限，多出的截掉并标记 `truncated`。服务端单次最多给 10 条。不给时按服务端的默认。
 */
maxResults?: number, };

export type WebSearchResult = { 
/**
 * 服务给的总结。
 */
content?: string, sources: Array<WebSearchSource>, truncated: boolean, };

export type WebSearchSource = { url: string, title?: string, snippet?: string, publishedAt?: string, };

export type SkillInvocationPolicy = { modelInvocable: boolean, userInvocable: boolean, };

export type SkillResourceBase = { "kind": "directory", path: string, } | { "kind": "url", url: string, } | { "kind": "opaque", description: string, };

export type SkillSummary = { 
/**
 * SKILL.md 的绝对路径；插件注册的没给时没有。
 */
path?: string, name: string, description: string, whenToUse?: string, invocation: SkillInvocationPolicy, 
/**
 * 来源：目录里的是 `repo`、`user`、`pack`、`system`，插件注册的是它给的值。
 */
source: string, 
/**
 * 正文归谁：目录里的是 `filesystem`，插件注册的是插件名。
 */
provider: string, resourceBase?: SkillResourceBase, };

export type SkillCatalogSnapshot = { skills: Array<SkillSummary>, 
/**
 * 全部 Skill 目录都读到了。有读不了的条目或目录时为 false，读到的照样给出。
 */
complete: boolean, };

export type SkillDefinition = { path?: string, name: string, description: string, whenToUse?: string, invocation: SkillInvocationPolicy, source: string, provider: string, resourceBase?: SkillResourceBase, 
/**
 * 去掉 frontmatter 的正文。
 */
content: string, metadata?: Record<string, unknown>, };

export type SkillRegistration = { 
/**
 * 只作显示；正文取 `content`，不读这个文件。
 */
path?: string, name: string, description: string, whenToUse?: string, 
/**
 * 不给时模型与用户都能用。
 */
invocation?: SkillInvocationPolicy, source: string, resourceBase?: SkillResourceBase, content: string, metadata?: Record<string, unknown>, };

export type CommandRegistration = { definitionId?: string, name: string, description: string, input?: CommandInputDescriptor, 
/**
 * `command/run` 记不记用户的输入，默认记。自己的会话事件已经带着输入的写 false，`args` 记成空串。
 */
recordInput?: boolean, };

export type CommandInputDescriptor = { 
/**
 * 用户输入之前显示的提示。
 */
hint: string, };

export type CommandRun = { 
/**
 * 这次调用记在 `command/run`、`command/done` 上的编号。
 */
commandId: string, sessionId: string, 
/**
 * 命令名后面的原文，含分隔的空白。
 */
rawInput: string, };

export type CommandResult = { "kind": "success", text?: string, 
/**
 * 拥有更完整呈现的那条会话事件。
 */
sourceEventSeq?: number, } | { "kind": "error", text: string, };

export type CommandDescriptor = { 
/**
 * 插件给的稳定身份。
 */
definitionId?: string, 
/**
 * 小写的命令名，不带斜杠。
 */
name: string, description: string, input?: CommandInputDescriptor, };

export type CommandExecution = { commandId: string, result: CommandResult, };

export type PermissionCatalog = { options: Array<PresetOption>, defaultOptions: Array<PresetOption>, defaultPreset: string, };

export type PresetOption = { value: string, name: string, sandbox?: SandboxMode, approval?: ApprovalPolicy, };

export type SandboxMode = "read-only" | "workspace-write" | "danger-full-access";

export type PresetSpec = { sandbox: SandboxMode, approval: ApprovalPolicy, };

export type SandboxPolicyRequest = { sessionId?: string, 
/**
 * 进行中工具调用的 token：读这次调用定下的模式。
 */
execution?: string, };

export type SandboxExecutionPolicy = { mode: SandboxMode, workspaceRoot: string, sessionId?: string, };

export type SandboxPolicy = { mode: 'read-only' | 'workspace-write', workspaceRoot: string, sessionId?: string, };

export type ConfinedArgv = { argv: Array<string>, enforcement: 'full' | 'partial', denialSignatures: Array<string>, runnerFailureRules: Array<RunnerFailureRule>, };

export type RunnerFailureRule = { fatalSignatures: Array<string>, };

export type ShellCommandRequest = { command: string, 
/**
 * 相对路径接在工作目录后面；不给时用工作目录。
 */
workdir?: string, timeoutMs?: number, onExpiry?: ShellExpiryPolicy, 
/**
 * 写给命令的 stdin，写完关上；不给时 stdin 是空的。
 */
stdin?: string, 
/**
 * 加给命令的环境变量，在清洗之后合并；`FTAI_*` 由宿主给，不能覆盖。
 */
env?: { [key in string]: string }, 
/**
 * 进行中工具调用的 token：按这次调用定下的模式围。不给时是插件自己的命令，按部署默认的模式（同 `sandboxPolicy.resolve()` 不给会话时），断网。
 */
execution?: string, };

export type ShellExpiryPolicy = "kill";

export type ShellCommandSpec = { command: string, workdir: string, timeoutMs: number, onExpiry: ShellExpiryPolicy, stdin?: string, env?: { [key in string]: string }, execution?: string, };

export type ShellFrame = { "kind": "started", id: string, } | { "kind": "finished", outcome: ShellOutcome, };

export type ShellOutcome = { status: ShellProcessStatus, exitCode: number | null, signal: string | null, timedOut: boolean, timeoutMs: number, stdout: ShellCollectedOutput, stderr: ShellCollectedOutput, sandbox?: ShellSandboxInfo, 
/**
 * 命令没有跑成（起不来、运行器自己失败）：错误码与说明，`result()` 以它拒绝。
 */
failure?: ShellFailure, 
/**
 * 上一次读取之后到结束的输出。
 */
rest: ShellProcessRead, };

export type ShellCollectedOutput = { 
/**
 * 截断时是尾部。
 */
text: string, truncated: boolean, spillPath?: string, };

export type ShellFailure = { code: string, message: string, };

export type ShellProcessRead = { 
/**
 * 上一次读取之后的输出，stderr 在 `[stderr]` 一节里。
 */
delta: string, lossy: boolean, stdoutSpillPath?: string, stderrSpillPath?: string, };

export type ShellProcessStatus = "running" | "completed" | "killed";

export type ShellSandboxInfo = { mode: SandboxMode, denied: boolean, runnerFailed: boolean, };

export type FtshareAccessToken = { token: string, 
/**
 * 到期时刻，Unix 毫秒。
 */
expiresAt: number, };

export type ResolvedCredential = { value: string, source: string, };

export type CredentialInfo = { 
/**
 * `resolve` 此刻能不能给出值。
 */
configured: boolean, 
/**
 * 给出值的来源层，同 `ResolvedCredential` 的 `source`；没有配置时没有。
 */
source?: string, 
/**
 * `set` 能不能写：插件的空间排在启动环境之前，总能写。
 */
writable: boolean, };

export type CredentialRecordInfo = { configured: boolean, kind?: CredentialRecordKind, writable: boolean, };

export type CredentialRecordKind = "api-key" | "grant";

export type CredentialRecordEntry = { key: string, kind: CredentialRecordKind, };

export type CredentialModifyFrame = { "kind": "current", lease: string, record: JsonValue | null, } | { "kind": "settled", record: JsonValue | null, };

export type CredentialUpdate = { "kind": "reference", reference: string, } | { "kind": "record", key: string, };

export type LoaderEntry = { name: string, enabled: boolean, 
/**
 * 必达通道（更新、公告），不能关。
 */
alwaysOn: boolean, 
/**
 * 随应用分发的插件。
 */
firstParty: boolean, version?: string, };

/** 宿主的扩展点：名字 → 交互方式、载荷与结论。 */
export interface HostPoints {
  /**
   * 工具执行前：放行、拒绝、取消，或要求审批。默认放行，工具本身要求审批时询问。监听要声明 `tools.intercept`。TS 插件的 `allow`
   * 代答这个默认询问：要声明 `approval.answer` 并经用户授权，否则照常弹卡、卡上写明插件的建议；代答不弹卡、记为插件代答，审批
   * 策略 never 时仍被拒、「替我审批」时仍交审查者；规则给的询问与拒绝盖不过。监听者失败当它没表态，带 `failClosed` 的按拒绝。
   */
  'tools/pre-execute': { kind: 'waterfall'; input: ToolExecution; output: PreToolDecision }
  /**
   * 包住工具执行：调用 `next` 得到结果（可以再调用一次重试），可以换 `exec.signal`，改不了参数与调用身份，也去不掉调用方的取消。
   * 工具可能跑很久，不设超时。监听者失败当它没表态：没调用 `next` 时照常执行工具，拿到过结果时用它；调用了还没拿到（插件进程
   * 不在时工具随之停下）与带 `failClosed` 的这次调用按失败收。
   */
  'tools/execute': { kind: 'waterfall'; input: ToolExecution; output: ToolResultData }
  /**
   * 工具结果写进会话之前：收下、换内容、拦下或追加上下文。不调用 `next` 时宿主补跑下游，下游拦下则拦下。监听者失败当它没表态，
   * 结果照下游的；带 `failClosed` 的换成固定的失败文本，不回退到原文。
   */
  'tools/post-execute': { kind: 'waterfall'; input: ToolSettled; output: PostExecuteDecision }
  /** 工具结果定下了（按模型给的顺序，紧接着记成 tool/result）。观察点，不等答复。 */
  'tools/result': { kind: 'observe'; input: ToolSettled; output: void }
  /** 工具注册或按 agent 的收起变了：重新读 `ctx.tools.schemas()`。观察点，没有载荷，不按 agent 过滤。 */
  'tools/change': { kind: 'observe'; input: null; output: void }
  /**
   * agent 建好：在这里按会话注册工具、提示词段与收起工具，从第一步起生效。新会话（`startup`）在交给调用方之前发：建会话、
   * 发送新会话的第一条消息时在输入排进队列之前，分叉（含侧聊与编辑重发）时在返回新会话之前；监听者失败时会话不建，
   * 错误原样交回调用方，输入退回。续上已有的会话（`resume`）与新建的子 agent 在第一步之前发，监听者失败只记日志。
   */
  'agent/created': { kind: 'wait'; input: AgentCreated; output: void }
  /** 模型的流式输出：每次模型调用按 start、若干 chunk、end 的顺序发。 */
  'agent/assistant-stream': { kind: 'observe'; input: AssistantStream; output: void }
  /** 每条落盘的会话事件；插件的会话投影由它驱动。 */
  'session/event': { kind: 'observe'; input: SessionEventNotice; output: void }
  /** 会话进了宿主的内存：新建的、读进来查看或续上的都算。同一个会话之后的 `session/event` 都在它之后。不能否决。 */
  'session/created': { kind: 'observe'; input: AgentRef; output: void }
  /** 会话从宿主的内存卸下：之后的 `session/event` 不会再有，排在 `agent/disposed` 之前。 */
  'session/disposed': { kind: 'observe'; input: AgentRef; output: void }
  /**
   * 一批事件写下之后（`ctx.sessions.flush` 时再发一次）：排在这批的 `session/event` 之后，宿主按顺序等监听者。插件据此
   * 落盘自己缓冲的事件。写入不等它；只有 `ctx.sessions.flush` 能拿到监听者的失败，其余的只记日志。
   */
  'session/flush': { kind: 'wait'; input: AgentRef; output: void }
  /** agent 从宿主内存卸下：按它留的注册随之撤销。再用到这个会话时它是一个新的 agent，再发一次 `agent/created`。 */
  'agent/disposed': { kind: 'observe'; input: AgentDisposed; output: void }
  /** agent 在空闲与运行之间切换。 */
  'agent/status': { kind: 'observe'; input: AgentStatusChange; output: void }
  /** 一步或一轮失败。 */
  'agent/error': { kind: 'observe'; input: AgentFailure; output: void }
  /** 一条消息进了收件箱。 */
  'agent/inbox/inserted': { kind: 'observe'; input: AgentInboxChange; output: void }
  /** 一条消息从收件箱被这一轮认领。 */
  'agent/inbox/claimed': { kind: 'observe'; input: AgentInboxClaimed; output: void }
  /** 一条消息从收件箱丢弃（撤下、删除、清空）。 */
  'agent/inbox/discarded': { kind: 'observe'; input: AgentInboxChange; output: void }
  /**
   * 一步开始之前：内层默认给出认领的输入与有变化时的运行环境快照，监听者在后面追加消息、替换消息或否决这一步（这一轮以
   * blocked 结束）。消息随之落盘。不调用 `next` 时宿主补跑下游，下游否决则否决。监听者失败当它没表态，带 `failClosed` 的否决。
   */
  'agent/pre-step': { kind: 'waterfall'; input: PreStep; output: PreStepDecision }
  /**
   * 模型调用发出之前：调用 `next` 得到这次的配置，返回替换后的配置可以换路由、推理强度与输出上限。换到没注册的路由时这一轮以错误结束；
   * 监听者失败当它没表态，用下游的配置，带 `failClosed` 的这一轮以错误结束。
   */
  'agent/request': { kind: 'waterfall'; input: AgentRequest; output: AgentRequestDecision }
  /**
   * 一次模型请求失败：返回 `{ kind: 'retry' }` 立即再请求一次（退避由监听者自己等），不计入内置重试；默认不接手，走内置的
   * 重试判断。超时或崩溃按不接手。
   */
  'agent/request-error': { kind: 'waterfall'; input: AgentRequestError; output: RequestErrorAction | null }
  /**
   * 每一步组装系统提示之前（`ctx.systemPrompt.assemble` 也经过）：调用 `next` 得到下游的组装，返回值就是这次的组装。可以改身份段（`deployment:persona-prefix`）。
   * 之后宿主恢复完整段，没有完整段时把回复语言段（`deployment:reply-language`）原样固定回身份段之后，运行环境段按注册的取值刷新、补回不可收起的段（沙箱与审批的说明都是），工具清单只认有执行者的工具。
   * 监听者失败当它没表态，用下游的组装；带 `failClosed` 的这一轮以错误结束。
   */
  'system-prompt/assemble': { kind: 'waterfall'; input: SystemPromptAssemble; output: AssembleDecision }
  /** 提示词段、运行环境段、变量、工具与工具提供者的注册有变化：不带载荷，监听者看到的已是变化之后的状态。 */
  'system-prompt/change': { kind: 'observe'; input: null; output: void }
  /**
   * 模型的流式输出，监听者可以改写：Agent 回路（含子 agent）的每次模型调用与插件的 `ctx.llm.stream` 都经过它，写进会话的是
   * 改写后的结果。调用 `next()` 得到下游的流，每次调用发起一次下游请求；不调用就是自己给出输出。载荷不能改：Agent 的请求由
   * 会话日志决定。Guardian（自动审批）、标题、压缩等宿主内部的调用不经过它。超时或崩溃时这次调用以 `error` 的 finish 结束。
   */
  'llm/stream': { kind: 'stream'; input: LlmStreamRequest; output: JsonValue }
  /** 模型路由、模型清单或可配置 provider 的目录变了：按 `listProviders`、`listModels`、`listConfigurableProviders` 重新取。 */
  'llm/adapters-updated': { kind: 'observe'; input: null; output: void }
  /**
   * 一轮在正常的停止点结束之前：模型不再调用工具、也没有插话时，宿主按顺序等全部监听者返回再记 `turn/end`。监听者在这里
   * 追加的插件记录落在 `turn/end` 之前；插进来的输入让这一轮再走一步。取消与出错结束的轮次不经过这里（看
   * `session/event` 里的 `turn/end`）；这一轮被取消时不再等。监听者失败只记日志，这一轮照常结束。
   */
  'agent/turn-stopping': { kind: 'wait'; input: TurnStopping; output: void }
  /**
   * 整份写入之前（0.12 的 `fs/write-intent`）：给出这次写入的条件。只有一个决定者：先返回的监听者说了算，不调用 `next`
   * （默认是 fs-observation-policy：读过的按读到的版本替换，没读过的只许新建）；要在写入之前做事又不改决定的监听者
   * prepend，调用 `next` 再原样返回（如本轮改动记录先存下原文件）。内层默认无条件。失败时这次写入以这个错误结束。
   * TS 插件的监听者只能收紧，一律排在最前：不调用 `next` 时宿主补跑下游，结论取更严的（无条件、带条件、报错）；监听者
   * 失败当它没表态，带 `failClosed` 的这次写入失败。TS 插件不能发起，写文件用 `fs.writeBytes`，由宿主在写之前跑它。
   */
  'fs/write-intent': { kind: 'waterfall'; input: FsIntent; output: { Ok : FsWriteIntent | null } | { Err : FsFailure } }
  /**
   * 编辑之前（0.12 的 `fs/edit-intent`）：给出这次编辑要核对的版本，或以错误拒绝（没读过的文件 `FS_NOT_OBSERVED`）。
   * 决定方式与 TS 插件的限制同 `fs/write-intent`；内层默认无条件。TS 插件不能发起，编辑用 `fs.editText`。
   */
  'fs/edit-intent': { kind: 'waterfall'; input: FsIntent; output: { Ok : string | null } | { Err : FsFailure } }
  /**
   * 文件工具确定地看到了一个目标在或不在（0.12 的 `fs/observed`）：读到时、确认不在时、写入与编辑之后。观察策略据此决定
   * 之后的写入条件。TS 插件只能监听：发起不算观察，放宽不了先读后改。
   */
  'fs/observed': { kind: 'observe'; input: FsObserved; output: void }
  /**
   * 归档之前问会话还有什么在跑（`archiveSession` 不带 `stopActivity` 时）：调用 `next` 得到下游的工作，把自己的加在前面返回。
   * 非空就拒绝归档，什么都不写。监听者藏不住下游报的工作；超时（60 秒）、崩溃或形状不对时按它没有报（坏插件不能永远挡住归档）。
   * 登记的写入在排队，监听者里不要调用会改登记的方法，否则等到超时。
   */
  'workspace/session-activity': { kind: 'waterfall'; input: SessionActivityRequest; output: Array<SessionActivity> }
  /**
   * 归档之后请各方停下这个会话的工作（`archiveSession` 带 `stopActivity` 时）：归档集已经落盘，停下引起的唤醒都已被挡住。监听者
   * 同时跑，宿主都等到结束；失败或超时（30 秒）只记日志，不影响别的监听者，也不撤销归档。发出停止请求即可，不要等工作结束。
   */
  'workspace/session-stop': { kind: 'wait'; input: SessionActivityRequest; output: void }
  /** Goal 的一次变更写进了会话：模型的工具、界面、插件与轮次驱动改的都算。 */
  'goal/changed': { kind: 'observe'; input: GoalChanged; output: void }
  /** 这个宿主进程是否在为 Goal 安排轮次变了（激活状态不落盘）。 */
  'goal/activation-changed': { kind: 'observe'; input: GoalActivationChanged; output: void }
  /** 已安排的任务变了（建、改、删、暂停、恢复、转移、投递）：重新读 `ctx.schedule`。观察点，没有载荷，一批变化可能合成一次。 */
  'schedule/changed': { kind: 'observe'; input: null; output: void }
  /**
   * 摘要请求失败、图片卸载也救不了时：监听者写下改动（如插件记录加消息投影）后返回 true，宿主重新计量这段范围、再请求一次；
   * 救不了就调用 `next`，默认不重试。每次压缩最多重试 3 次。超时（60 秒）或崩溃按不重试。
   */
  'compaction/summary-error': { kind: 'waterfall'; input: CompactionSummaryError; output: boolean }
  /** 一段子 agent 的常驻开始了（新建或冷恢复，工具与插件起的都算）。与 `subagent/end` 按 `runId` 成对，同一段先发它。观察点，不等答复。 */
  'subagent/start': { kind: 'observe'; input: SubagentRunInfo; output: void }
  /** 一段子 agent 的常驻结算了。观察点，不等答复。 */
  'subagent/end': { kind: 'observe'; input: SubagentRunEndInfo; output: void }
  /**
   * 向用户提问之前（`ask_user_question` 与 `ctx.userQuestions.ask` 都经过）：调用 `next` 交给后面的监听者，最后到界面的提问卡片，等待用户的
   * 时间不计入监听者的上限；不调用就是替用户作答。监听者抛错、超时（60 秒）或进程不在时不算作答，交给下一个。
   */
  'user-questions/request': { kind: 'waterfall'; input: AskUserQuestionRequestEvent; output: AskUserQuestionDecision }
  /** Skill 可能变了（开关、安装卸载、能力包、插件注册、磁盘上的改动）：不带载荷，按 `ctx.skills` 重新读。 */
  'skills/change': { kind: 'observe'; input: null; output: void }
  /** 命令表变了（注册或撤销）：不带载荷，按 `ctx.commands.list` 重新读。不按 agent 过滤。 */
  'commands/change': { kind: 'observe'; input: null; output: void }
  /**
   * 工具调用要批准时（0.12 的 `approval/request`）：返回结论作答，调用 `next` 交给下一个，最里层是界面卡片。监听要声明
   * `approval.observe`。「替我审批」的会话与审批策略 never 的会话不派发。`allowed-once` 等于用户批准这一次，包括提权；要声明
   * `approval.answer` 并经用户授权，否则当它没表态、交给下一个，卡上写明插件的建议。`next` 给出拒绝或取消之后不能改成 `allowed-once`，
   * 改了照 `next` 的结论；`next` 是 `unavailable`（没有应答方）时照样可以作答。抛错、崩溃、自身用时超过 60 秒（等 `next` 的时间
   * 不算）、返回值不是四种之一时当它没表态，交给下一个（最后是界面的卡片），已经拿到 `next` 的结论时用它；带 `failClosed` 的
   * 是 `unavailable`，不转放行，也不转下一个。这一轮被取消时是 `cancelled`。
   */
  'approval/request': { kind: 'waterfall'; input: ApprovalRequestEvent; output: ApprovalAnswer }
  /** 权限预设的目录变了（0.12 的 `permission-presets/catalog-changed`）：重新取 `permissionPresets.catalog()`。预设表是写死的，现在不会触发。 */
  'permission-presets/catalog-changed': { kind: 'observe'; input: null; output: void }
}

/** 扩展点名 → 交互方式与 SDK 是否另包一层，运行时按它把监听转发给宿主。 */
export const HOST_POINTS = {
  'tools/pre-execute': { kind: 'waterfall', wrapped: true },
  'tools/execute': { kind: 'waterfall', wrapped: true },
  'tools/post-execute': { kind: 'waterfall', wrapped: true },
  'tools/result': { kind: 'observe', wrapped: true },
  'tools/change': { kind: 'observe', wrapped: false },
  'agent/created': { kind: 'wait', wrapped: true },
  'agent/assistant-stream': { kind: 'observe', wrapped: true },
  'session/event': { kind: 'observe', wrapped: true },
  'session/created': { kind: 'observe', wrapped: true },
  'session/disposed': { kind: 'observe', wrapped: true },
  'session/flush': { kind: 'wait', wrapped: true },
  'agent/disposed': { kind: 'observe', wrapped: true },
  'agent/status': { kind: 'observe', wrapped: true },
  'agent/error': { kind: 'observe', wrapped: true },
  'agent/inbox/inserted': { kind: 'observe', wrapped: true },
  'agent/inbox/claimed': { kind: 'observe', wrapped: true },
  'agent/inbox/discarded': { kind: 'observe', wrapped: true },
  'agent/pre-step': { kind: 'waterfall', wrapped: true },
  'agent/request': { kind: 'waterfall', wrapped: true },
  'agent/request-error': { kind: 'waterfall', wrapped: true },
  'system-prompt/assemble': { kind: 'waterfall', wrapped: true },
  'system-prompt/change': { kind: 'observe', wrapped: false },
  'llm/stream': { kind: 'stream', wrapped: true },
  'llm/adapters-updated': { kind: 'observe', wrapped: false },
  'agent/turn-stopping': { kind: 'wait', wrapped: true },
  'fs/write-intent': { kind: 'waterfall', wrapped: true },
  'fs/edit-intent': { kind: 'waterfall', wrapped: true },
  'fs/observed': { kind: 'observe', wrapped: true },
  'workspace/session-activity': { kind: 'waterfall', wrapped: false },
  'workspace/session-stop': { kind: 'wait', wrapped: false },
  'goal/changed': { kind: 'observe', wrapped: false },
  'goal/activation-changed': { kind: 'observe', wrapped: false },
  'schedule/changed': { kind: 'observe', wrapped: false },
  'compaction/summary-error': { kind: 'waterfall', wrapped: false },
  'subagent/start': { kind: 'observe', wrapped: false },
  'subagent/end': { kind: 'observe', wrapped: false },
  'user-questions/request': { kind: 'waterfall', wrapped: true },
  'skills/change': { kind: 'observe', wrapped: false },
  'commands/change': { kind: 'observe', wrapped: false },
  'approval/request': { kind: 'waterfall', wrapped: true },
  'permission-presets/catalog-changed': { kind: 'observe', wrapped: false },
} as const satisfies { [Point in keyof HostPoints]: { kind: HostPoints[Point]['kind']; wrapped: boolean } }

/** 宿主的服务：服务名 → 方法名 → 交互方式、按位置的参数、结论与回调。 */
export interface HostServices {
  /** 注册模型可调用的工具（0.12 的 `ctx.tools`）。 */
  'tools': {
    /** 注册一个工具，执行时经回调回到插件。 */
    'register': { kind: 'register'; args: [tool: ToolRegistration]; output: void; callback: { input: ToolRequest; output: ToolReply } }
    /** 按 agent 收起全局工具（多个限制取交集）。 */
    'restrict': { kind: 'register'; args: [agent: string, filter: ToolFilter]; output: void }
    /**
     * 说明这个插件按需加载的工具：`purpose` 进系统提示词的索引表，`instructions` 在有工具加载之后才接在表后面。同一个
     * 插件以后说明的为准，随这项注册撤销。没有说明时索引表按工具各列一行，取各自描述的第一句。
     */
    'describe': { kind: 'register'; args: [group: ToolGroupSpec]; output: void }
    /**
     * 只能拒绝的关口：排在全部 `tools/pre-execute` 与审批之后、工具体之前。回调给出理由即拒绝，给 null 不改变结论；抛错、
     * 超时或插件进程不在时当它没表态，`failClosed` 为 true 时按拒绝。`agent` 给出时只管这个 agent 的调用。要声明
     * `tools.intercept`。
     */
    'guard': { kind: 'register'; args: [agent: string | null, failClosed: boolean | null]; output: void; callback: { input: ToolExecution; output: string | null } }
    /** 按名字读工具的 schema，不含执行体；`agent` 给出时按它看到的，不给时按全局的。没有时为 null。 */
    'get': { kind: 'call'; args: [name: string, agent: string | null]; output: ToolSchema | null }
    /** 看得到的工具的 schema，按名字排好；`agent` 给出时按它看到的（不论延迟加载与否），不给时按全局的。 */
    'schemas': { kind: 'call'; args: [agent: string | null]; output: Array<ToolSchema> }
    /** 按参数判定一次调用能否并发；不认识的工具、超时、崩溃或不是 true 都是 `exclusive`。 */
    'executionMode': { kind: 'call'; args: [query: ToolModeQuery]; output: ToolExecutionMode }
    /**
     * 执行一次工具调用，走模型发起时的同一条路：`tools/pre-execute`、审批、`guard`、沙箱、`tools/execute`、`tools/post-execute`。
     * 不写 tool/call 与 tool/result；要审批时写 approval/asked 与 approval/decided，所以要审批的调用只能在进行中的一轮里。
     * 没有这个 agent 时报 `agent/session-not-found`，归档的会话报 `agent/session-archived`。
     */
    'execute': { kind: 'call'; args: [input: ToolExecuteInput]; output: ToolExecuted }
  }
  /**
   * 系统提示词的段、运行环境段、变量与工具提供者（0.12 的 `ctx.systemPrompt`）。`agent` 给出时只对这个 agent 生效；经回调取值的
   * 内容在每一步组装之前取好，失败或超时时这一轮以错误结束。
   */
  'systemPrompt': {
    /** 注册一段；同一层里重名时失败。`text` 不给时经回调取值。 */
    'section': { kind: 'register'; args: [agent: string | null, section: PromptSectionSpec]; output: void; callback: { input: PromptScope; output: string } }
    /** 注册一段运行环境；同一层里重名时失败，沙箱与审批说明的名字保留。`text` 不给时经回调取值。 */
    'context': { kind: 'register'; args: [agent: string | null, context: PromptContextSpec]; output: void; callback: { input: PromptScope; output: string } }
    /** 收起可选的运行环境段（不可收起的段不受影响），随这项注册撤销。 */
    'suppressRuntimeContext': { kind: 'register'; args: [agent: string | null]; output: void }
    /** 注册工具 schema 的提供者：每一步取值，给出的名字必须是这个 agent 看得到的、有执行者的工具。 */
    'tools': { kind: 'register'; args: [agent: string | null]; output: void; callback: { input: PromptScope; output: ToolProviderResult } }
    /** 注册提示词变量，经回调取值；同一层里重名时失败。 */
    'variable': { kind: 'register'; args: [agent: string | null, name: string]; output: void; callback: { input: PromptScope; output: string | null } }
    /** 只读地组装一次：取值、跑瀑布，不写会话。 */
    'assemble': { kind: 'call'; args: [agent: string | null]; output: PromptAssembly }
    /** 按已接受的组装刷新运行环境段：注册着的重新取值，只由瀑布加上的保留，缺的不可收起的段补回。 */
    'refreshContext': { kind: 'call'; args: [assembly: PromptAssembly, agent: string | null]; output: PromptAssembly }
  }
  /**
   * 插件后端给界面的 remote（0.12 的 `TypertRemoteService`）：SDK 的 `TypertRemoteService` 用它挂载命名空间，
   * 界面经宿主协议的 `pluginRemote.*` 调用。
   */
  'pluginRemote': {
    /** 挂载一个命名空间，随服务撤销；同名命名空间已挂载时失败。 */
    'mount': { kind: 'register'; args: [namespace: string, methods: Array<RemoteMethod>]; output: void; callback: { input: RemoteInvocation; output: JsonValue } }
  }
  /** 会话日志（0.12 的 `ctx.sessions` 与 `appendPluginRecord`）。 */
  'sessions': {
    /** 追加一条插件记录（可忽略的会话事件，模型看不到），返回它的 seq。 */
    'appendPluginRecord': { kind: 'call'; args: [sessionId: string, recordType: string, data: JsonValue]; output: number }
    /**
     * 会话里已落盘的事件（v4 的行，`sourceEventSeqs` 已展开），按 seq 取 `fromSeq` 到 `toSeq`，两端都含，不给时不限；插件进程
     * 据此整批折叠会话投影。
     */
    'events': { kind: 'call'; args: [sessionId: string, fromSeq: number | null, toSeq: number | null]; output: Array<JsonValue> }
    /** 完整的会话头（v4 的首行）；没有这个会话时为 null。 */
    'header': { kind: 'call'; args: [sessionId: string]; output: JsonValue | null }
    /** 模型此刻看得到的事件，按顺序（0.12 的 `session.surface`）。 */
    'surface': { kind: 'call'; args: [sessionId: string]; output: Array<JsonValue> }
    /** 下一个事件的 seq，即日志长度（0.12 的 `session.seq`）；没有这个会话时为 0。 */
    'seq': { kind: 'call'; args: [sessionId: string]; output: number }
    /**
     * 校验新会话的 id 与工作目录（绝对路径，不给时用宿主的默认目录）并给出会话头的字段，不进内存。已有这个 id 时报
     * `session/exists`。
     */
    'prepare': { kind: 'call'; args: [sessionId: string | null, cwd: string | null]; output: PreparedSession }
    /**
     * 把校验过的会话放进内存，发 `session/created`（不发 `agent/created`，要驱动它用 `agents.resume`）。插件拿着它，不按
     * 空闲卸下，直到 `release` 或插件进程退出。第一次写入时才落盘。
     */
    'enter': { kind: 'call'; args: [session: PreparedSession]; output: void }
    /** 等 `session/created` 发到监听者手里。不在内存里时报 `session/not-found`。 */
    'announce': { kind: 'call'; args: [sessionId: string]; output: void }
    /** 放开 `enter`、`fork` 拿着的会话：下一次核对时（最长约 1 分钟）卸下，有人在用时留下。 */
    'release': { kind: 'call'; args: [sessionId: string]; output: void }
    /**
     * 从来源的 `boundary`（含，不给时是最后一个事件）分叉出新会话并拿着它，种子只经这里带入。新会话发 `agent/created`，
     * 挂到来源所在的工作区。错误码：`session/not-found`、`session/fork-unavailable`、`session/exists`。
     */
    'fork': { kind: 'call'; args: [source: string, boundary: number | null, childSessionId: string | null]; output: AgentRef }
    /**
     * 等这个会话已发出的 `session/event` 都到了监听者手里，再按顺序等 `session/flush` 的监听者；第一个失败的错误交回。
     * 宿主记事件时同步落盘，结果总是 true。
     */
    'flush': { kind: 'call'; args: [sessionId: string]; output: boolean }
    /** 会话日志里的几个位置。 */
    'lifecycle': { kind: 'call'; args: [sessionId: string]; output: SessionLifecycle }
    /** 追加一条可忽略的事件，返回记下的事件。类型只收插件记录的写法（`plugin:...`），核心事件类型报 `session/event-type-not-allowed`。 */
    'append': { kind: 'call'; args: [sessionId: string, eventType: string, data: JsonValue]; output: JsonValue }
    /** 最后一个 `request/header` 的 `header`；还没有请求过时为 null。 */
    'requestHeader': { kind: 'call'; args: [sessionId: string]; output: JsonValue | null }
    /** 最后一个 `request/context` 的内容；还没有时为 null。 */
    'requestContext': { kind: 'call'; args: [sessionId: string]; output: JsonValue | null }
    /** 模型此刻看到的消息（0.12 的 `session.deriveMessages()`）：改写已生效，日志不变。投影失败时报 `session/message-projection-failed`。 */
    'deriveMessages': { kind: 'call'; args: [sessionId: string]; output: Array<JsonValue> }
    /** 一条事件（v4 的行）对应的模型可见消息，改写已生效；不产生消息的事件为 null。投影失败同 `deriveMessages`。 */
    'deriveEventMessage': { kind: 'call'; args: [sessionId: string, event: JsonValue]; output: JsonValue | null }
    /**
     * 登记一个事件类型的消息投影（只收 `plugin:...`，`plugin:ftai/` 留给 FtAi 自己）：派生消息时宿主经回调问插件。同一个类型只能有一项，
     * 撤销后这种事件被忽略，消息回到原文。
     */
    'registerMessageProjection': { kind: 'register'; args: [eventType: string]; output: void; callback: { input: MessageProjectionCall; output: Array<[number, JsonValue]> } }
  }
  /**
   * Agent 预设（0.12 的 `ctx.agentPresets`，SDK 2.4.0 起）：内置的 `ftai` 加插件注册的。会话建立时
   * 定下预设（会话头的 `agentPreset`），第一轮之前可以换（记 `agent-preset/selected`），之后锁定。预设不在了的会话能看，不能接着
   * 对话（发送与开轮报 `agent-preset/not-found`）。默认预设只由用户在设置里改。
   */
  'agentPresets': {
    /** 名册：内置的在最前，其余按 `order`、id。 */
    'list': { kind: 'call'; args: []; output: AgentPresetRoster }
    /** 这个会话此刻的预设（建立时的，或第一轮之前换成的）；不在内存里时从日志读，没有这个会话时为 null。 */
    'presetOf': { kind: 'call'; args: [sessionId: string]; output: string | null }
    /**
     * 第一轮之前换预设，返回换成的。开始过一轮报 `agent-preset/locked`，没有这个预设报 `agent-preset/not-found`，没有这个
     * 会话报 `session/not-found`。已经是它时什么都不记。
     */
    'select': { kind: 'call'; args: [sessionId: string, agentPreset: string]; output: string }
    /**
     * 注册一个预设，随这项注册撤销（插件停用、卸载时预设随之没了）。id 空、与已有的重名时报 `agent-preset/invalid`。要声明
     * `presets.register`。
     */
    'register': { kind: 'register'; args: [definition: AgentPresetDefinition]; output: void }
  }
  /**
   * 只读地读用户全部的会话，含不在内存里的（0.12 的 `ctx.sessionPersistence` 的读取部分，插件进程据此另给 `sessionQuery`）。
   * 要声明 `sessions.history`。只读：不读进内存、不取写锁，写会话照旧经 `sessions`。还没落盘的新会话不在这里。
   */
  'sessionPersistence': {
    /** 存着的全部会话，含子 agent 的，不保证顺序；读不出的跳过。只读会话头，不读日志正文。 */
    'list': { kind: 'call'; args: []; output: Array<StoredSession> }
    /** 存着的一个会话；没有时为 null。 */
    'stat': { kind: 'call'; args: [sessionId: string]; output: StoredSession | null }
    /**
     * 读一段日志：seq 从 `offset`（不给时为 0）起最多 `length` 个（不给时到末尾），超出末尾时为空。没有这个会话时为 null，
     * 日志读不出来时报 `session/unreadable`。
     */
    'read': { kind: 'call'; args: [sessionId: string, offset: number | null, length: number | null]; output: StoredRead | null }
  }
  /**
   * agent 的生命周期（0.12 的 `ctx.agents`）。经这里拿到的 agent 不按空闲卸下，直到 `dispose` 或插件进程退出。`create`、
   * `resume` 的 `env` 给模型在这个会话里跑的命令加环境变量，随持有一起撤掉。要的模型路由没有时报 `llm/provider-unavailable`，
   * `details` 是 `{ provider, reason }`（`reason` 如 `signed-out`、`unreachable`，没说明时为 null）。
   */
  'agents': {
    /** 建一个 agent，交出之前发 `agent/created`，监听者失败时不建。 */
    'create': { kind: 'call'; args: [options: CreateAgent]; output: AgentRef }
    /** 接手一个已有的会话；这个宿主进程里还没发过 `agent/created` 时在这里发，监听者失败时报错。 */
    'resume': { kind: 'call'; args: [options: ResumeAgent]; output: AgentRef }
    /** 放手：停下在跑的一轮（待处理的输入留着）、放手它持有的 agent，等它们停下；没人跟随时会话在下一次核对时（最长约 1 分钟）卸下。 */
    'dispose': { kind: 'call'; args: [sessionId: string]; output: void }
    /** 内存里全部的 agent，按建立的先后。 */
    'list': { kind: 'call'; args: []; output: Array<AgentRef> }
    /** 没有持有者的 agent（子 agent 与插件建的带持有者的除外）。 */
    'roots': { kind: 'call'; args: []; output: Array<AgentRef> }
    /** `owner` 是这个 agent 的直接持有者。 */
    'isOwnedBy': { kind: 'call'; args: [sessionId: string, owner: string]; output: boolean }
  }
  /** 驱动一个 agent（0.12 的 `Agent` 上的方法）：SDK 包在 agent 的句柄上。子 agent 的会话拒绝写入。 */
  'turn': {
    /** 把消息放进收件箱的一张清单，`wakeup` 时唤醒驱动（这一轮已经取消时插话改排队）。 */
    'send': { kind: 'call'; args: [sessionId: string, message: UserMessage, target: InboxTarget, wakeup: boolean]; output: void }
    /** 取消在跑的这一轮或维护任务；不留待处理的输入时先清空它们。没有在跑时只清空。 */
    'cancel': { kind: 'call'; args: [sessionId: string, cause: AgentCancelCause, options: CancelOptions | null]; output: void }
    'status': { kind: 'call'; args: [sessionId: string]; output: AgentStatus }
    /** 等到没有驱动与维护任务在跑，也没有接着要跑的。 */
    'whenIdle': { kind: 'call'; args: [sessionId: string]; output: void }
    /** 这个 agent 此刻的请求配置。 */
    'options': { kind: 'call'; args: [sessionId: string]; output: AgentOptions }
    'inbox': { kind: 'call'; args: [sessionId: string]; output: InboxState }
    /** 同数组的 splice：负的 `start` 从末尾算，返回删掉的消息；删掉的记作丢弃。 */
    'spliceInbox': { kind: 'call'; args: [sessionId: string, target: InboxTarget, start: number, deleteCount: number, inserted: Array<UserMessage>]; output: Array<JsonValue> }
    /** 撤下一条（记作丢弃），返回它是否还在。 */
    'removeFromInbox': { kind: 'call'; args: [sessionId: string, messageId: string]; output: boolean }
    /** 原地换掉一条，返回它是否还在。 */
    'replaceInInbox': { kind: 'call'; args: [sessionId: string, messageId: string, message: UserMessage]; output: boolean }
    /** 丢弃全部待处理的输入，先插话后排队。 */
    'clearInbox': { kind: 'call'; args: [sessionId: string]; output: void }
    /**
     * 占住空闲的 agent 做维护（0.12 的 `runMaintenance`）：先给一条 `started`；`agent.cancel` 时再给一条 `cancelled`。丢掉流（插件
     * 做完、取消或插件进程退出）即放开，期间的发送排进队列，放开后接着跑。不空闲时报 `agent/busy`。
     */
    'maintain': { kind: 'stream'; args: [sessionId: string]; output: MaintenanceSignal }
  }
  /** 新对话的默认模型（0.12 的 `ctx.agentDefaultModel`）。 */
  'agentDefaultModel': {
    /** 当前的默认模型；没有时为 null。 */
    'currentSelection': { kind: 'call'; args: []; output: DefaultModelSelection | null }
    /** 改默认模型，新对话从此用它；模型不可用时报错。 */
    'saveSelection': { kind: 'call'; args: [selection: DefaultModelSelection]; output: void }
  }
  /** 文件（0.12 的 `ctx.fs`）：与文件工具同一套路径解析与写入。不是权限边界（TS 插件进程本来就能读写本机文件）。 */
  'fs': {
    /** 解析路径；相对路径按 `cwd`，不给时用宿主的默认目录。不存在的路径也能定位。 */
    'resolve': { kind: 'call'; args: [path: string, cwd: string | null]; output: FsResolved }
    /** 元数据；不存在时为 null。 */
    'stat': { kind: 'call'; args: [target: FsTarget]; output: FsInfo | null }
    /** 读出整份文件，字节按 base64；超过 `maxBytes` 报 `FS_TOO_LARGE`。 */
    'readBytes': { kind: 'call'; args: [target: FsTarget, maxBytes: number]; output: string }
    /**
     * 写入整份二进制（字节按 base64）：`execution`（工具调用的 token）给出时先跑 `fs/write-intent`，本轮改动记录据此
     * 存下原文件，沙箱按这次调用；调用已经结束或 token 不对时拒绝。不给时是插件自己的写入，按部署默认的模式围住。写入条件只看
     * `expected`（不给即无条件），不用瀑布的结论。
     * 在目标目录里原子发布，沿用原文件的权限，缺的父目录一并建。
     */
    'writeBytes': { kind: 'call'; args: [target: FsTarget, data: string, execution: string | null, expected: FsWriteIntent | null]; output: FsWritten }
    /** 路径本身的元数据，不跟随最后一段的符号链接；不存在时为 null。相对路径的规则同 `resolve`。 */
    'lstat': { kind: 'call'; args: [path: string, cwd: string | null]; output: FsPathInfo | null }
    /** 读出整份 UTF-8 文本：开头的 BOM 去掉，二进制或不是合法 UTF-8 报 `FS_NOT_TEXT`，超过 10 MiB 报 `FS_TOO_LARGE`。 */
    'readText': { kind: 'call'; args: [target: FsTarget]; output: string }
    /**
     * 从字节偏移 `offset` 读一块文本，判断规则同 `readText`，没有大小上限：SDK 的 `streamText` 逐块调用，调用方不要下一块时
     * 宿主不多读。不完整的 UTF-8 留给下一块。
     */
    'readTextChunk': { kind: 'call'; args: [target: FsTarget, offset: number]; output: FsTextChunk }
    /** 按偏移读一段原始字节（base64）：文件在这一段里结束时短一些，`offset` 在文件末尾之后时为空。`length` 超过 10 MiB 报 `FS_TOO_LARGE`。 */
    'readByteRange': { kind: 'call'; args: [target: FsTarget, offset: number, length: number]; output: string }
    /** 列目录的直接子项，不读内容，不保证顺序（SDK 按名字排）。超过 10000 项报 `FS_TOO_LARGE`。 */
    'listDir': { kind: 'call'; args: [target: FsTarget]; output: Array<FsDirEntry> }
    /**
     * 按字面替换编辑。`execution`（工具调用的 token）给出时先跑 `fs/edit-intent`、核对它的结论，沙箱按这次调用，改完发
     * `fs/observed`；调用已经结束或 token 不对时拒绝。不给时是插件自己的改动，不问瀑布，按部署默认的模式围住（同 `sandboxPolicy.resolve()` 不给会话时）。
     * `expected` 是调用方要求的版本，与瀑布的结论都要满足。
     */
    'editText': { kind: 'call'; args: [target: FsTarget, edit: FsEditRequest, execution: string | null, expected: string | null]; output: FsEditOutcome }
  }
  /** 监听文件变化（SDK 的 `ctx.fs.watch`）。不是单独的 `ctx` 服务：实现在文件插件里，不属于 Agent 核心的文件服务。 */
  'fsWatch': {
    /**
     * 监听一个绝对路径：文件只报它自己，目录报直接子项，不存在的路径等它出现。先给一条 `ready`，200ms 内的变化合并成一条
     * `changed`。丢掉流即停止。
     */
    'watch': { kind: 'stream'; args: [path: string]; output: FsWatchFrame }
  }
  /** 附件（0.12 的 `ctx.attachments`）。 */
  'attachments': {
    /** 图片准入的上限。宿主里是常量。 */
    'imageLimits': { kind: 'call'; args: []; output: ImageAttachmentLimits }
    /** 只校验一张图片，不存（0.12 的 `validateImage`）：准入与规范化同 `saveImage`。 */
    'validateImage': { kind: 'call'; args: [image: ImageUpload]; output: void }
    /** 存一批图片，同 0.12 的 `saveImages`：先整批检查，全部准入、规范化通过才写入；结论与输入同序。 */
    'saveImages': { kind: 'call'; args: [images: Array<ImageUpload>]; output: Array<ImageRef> }
    /** 存一张图片（0.12 的 `saveImage`）：不做整批的检查。 */
    'saveImage': { kind: 'call'; args: [image: ImageUpload]; output: ImageRef }
    /** 读出一张图片并核对（base64）：摘要、格式、尺寸与字节数都与引用一致。 */
    'readImage': { kind: 'call'; args: [image: ImageRef]; output: string }
    /** 图片对象在宿主上的绝对路径，不读对象。 */
    'imageHostPath': { kind: 'call'; args: [image: ImageRef]; output: string }
    /** 一张图片按 `target` 的请求版本（0.12 的 `readImageRequest`），与模型请求共用缓存。 */
    'readImageRequest': { kind: 'call'; args: [image: ImageRef, target: ImageRequestTarget]; output: RequestImageVersion }
    /** 原样存下一个文件（0.12 的 `saveFile`、`admitEncodedFile`），不限大小。 */
    'saveFile': { kind: 'call'; args: [file: FileUpload]; output: FileRef }
    /**
     * 分块上传一个文件（SDK 的 `saveFileStream`）：先给一条 `started` 带上传编号，之后 `appendFile` 逐块追加、`finishFile` 结束，
     * 存好后给一条 `saved`。流被丢掉（插件中止、插件进程退出）或两块之间超过 5 分钟没有新块时上传失败，暂存文件删除，不留下半个附件。
     */
    'uploadFile': { kind: 'stream'; args: [name: string | null]; output: FileUploadFrame }
    /** 追加一块（base64）。宿主写不过来时等。 */
    'appendFile': { kind: 'call'; args: [upload: string, data: string]; output: void }
    /** 不再有新块；结果由 `uploadFile` 的流给出。 */
    'finishFile': { kind: 'call'; args: [upload: string]; output: void }
    /** 从 `offset` 读一块存下的文件（最多 64 KiB，base64），读完时为空。SDK 的 `readFileStream` 逐块调用并核对摘要。 */
    'readFileChunk': { kind: 'call'; args: [file: FileRef, offset: number]; output: string }
    /** 文件在宿主上的绝对路径（以文件名结尾），不读对象。 */
    'fileHostPath': { kind: 'call'; args: [file: FileRef]; output: string }
  }
  /** 模型（0.12 的 `ctx.llm`）：注册模型路由、按 id 取模型信息、插件直接调用模型。 */
  'llm': {
    /**
     * 注册一条路由（0.12 的 `registerAdapter`）：一个 provider 与它的模型清单，每次请求经回调向插件取地址与凭据，回调的载荷是
     * provider 名。清单变了就撤销旧的注册、再注册一次。
     */
    'registerRoute': { kind: 'register'; args: [route: RouteDeclaration]; output: void; callback: { input: string; output: RouteCredentials } }
    /**
     * 注册自带流式实现的路由（0.12 的 `registerAdapter`）：插件自己发 HTTP，回调逐块给出 v4 的 StreamChunk，宿主核对形状。
     * `token` 是插件进程生成的，`replaceAdapterRoutes` 据此找到这项注册。
     */
    'registerAdapter': { kind: 'register'; args: [token: string, routes: Array<RouteDeclaration>]; output: void; callback: { input: LlmStreamRequest; output: JsonValue } }
    /**
     * 整体替换这项注册的路由，适配器不变：校验不过（`DUPLICATE_ADAPTER`、`INVALID_ADAPTER`）时原样不动，注册已撤销时报
     * `REGISTRATION_DISPOSED`。
     */
    'replaceAdapterRoutes': { kind: 'call'; args: [token: string, routes: Array<RouteDeclaration>]; output: void }
    /** 注册了的路由，按模型目录的顺序。后台服务刚启动、账号的模型清单还在第一次加载时先等它，最多 10 秒。 */
    'listProviders': { kind: 'call'; args: []; output: Array<LlmProviderInfo> }
    /** 一条路由的模型，藏起来的不列；没有这个 provider 报 `NO_ADAPTER`。路由还没有、第一次加载还没完时先等，同 `listProviders`。 */
    'listModels': { kind: 'call'; args: [provider: string]; output: Array<LlmModelInfo> }
    /** 声明可以经配置启用的 provider，随注册撤销。空的、字段不对报 `INVALID_DIRECTORY`，已被声明报 `DUPLICATE_DIRECTORY`。 */
    'registerConfigurableProviders': { kind: 'register'; args: [token: string, entries: Array<LlmConfigurableProvider>]; output: void }
    /** 整体替换这项声明；校验不过时原样不动，可以换成空的。 */
    'replaceConfigurableProviders': { kind: 'call'; args: [token: string, entries: Array<LlmConfigurableProvider>]; output: void }
    /** 声明了的 provider，按声明的顺序。 */
    'listConfigurableProviders': { kind: 'call'; args: []; output: Array<LlmConfigurableProvider> }
    /** 按设置命名空间注册模型发现，回调问一个端点；同一命名空间已注册报 `DUPLICATE_DISCOVERY`。 */
    'registerModelDiscovery': { kind: 'register'; args: [settingsNs: string]; output: void; callback: { input: LlmModelDiscoveryRequest; output: Array<LlmDiscoveredModel> } }
    /** 问一个草稿端点有哪些模型，结果按 id 去重。没有注册报 `NO_DISCOVERY`，`provider` 与 `baseURL` 都没有报 `INVALID_DISCOVERY`。 */
    'discoverModels': { kind: 'call'; args: [settingsNs: string, request: LlmModelDiscoveryRequest]; output: Array<LlmDiscoveredModel> }
    /** 路由的重试策略；没有这个 provider 报 `NO_ADAPTER`。 */
    'providerRetryPolicy': { kind: 'call'; args: [provider: string]; output: ResolvedRetryPolicy }
    /** 路由给这个模型声明的图片定价；没有这条路由或没有声明时为 null。 */
    'imageRequestPricing': { kind: 'call'; args: [provider: string, model: string]; output: LlmImageRequestPricing | null }
    /** 文件附件进请求时的文本，与派发时用的相同。 */
    'fileRequestText': { kind: 'call'; args: [file: UserFile]; output: string }
    /** 按模型校验配置、补上路由的默认值（输出上限、推理档位），与 `stream` 共用同一份规则。 */
    'resolveCallConfig': { kind: 'call'; args: [config: LlmCallConfig]; output: LlmCallConfig }
    /** `prepareCall` 的第一步：钉住路由的注册快照。句柄是一个 id，不带凭据。 */
    'bindCall': { kind: 'call'; args: [provider: string, model: string]; output: BoundCall }
    /** `prepareCall` 的第二步：按钉住的快照校验配置、补上默认值。 */
    'configureBoundCall': { kind: 'call'; args: [id: string, config: LlmCallConfig]; output: PreparedCallInfo }
    /** 经钉住的快照派发一次，只能一次：凭据这时才向注册方取。配置对不上或句柄失效时唯一的一块是 `INVALID_PREPARED_CALL` 的 finish。 */
    'streamPrepared': { kind: 'stream'; args: [id: string, request: GenerateRequest]; output: JsonValue }
    /** 按 id 取模型信息：没有这个 provider 报 `NO_ADAPTER`，有 provider 没有这个模型报 `UNKNOWN_MODEL`。 */
    'resolveModelInfo': { kind: 'call'; args: [provider: string, model: string]; output: LlmModelInfo }
    /**
     * 直接调用模型：逐条给出会话格式 v4 的 StreamChunk，最后两条是 usage 与 finish；失败也是 finish（`reason.kind` 为
     * `error`，带 `failure.code`）。不重试。
     */
    'stream': { kind: 'stream'; args: [request: GenerateRequest]; output: JsonValue }
  }
  /** 审批（0.12 的 `ctx.approval`）：读与切换会话的审批策略，工具执行中途申请批准。 */
  'approval': {
    /** 部署默认的审批策略。 */
    'config': { kind: 'call'; args: []; output: ApprovalConfig }
    /** 会话记下的审批策略，不套默认；没有记录时为 null。没有这个会话报 `agent/session-not-found`。 */
    'overrideOf': { kind: 'call'; args: [sessionId: string]; output: ApprovalPolicy | null }
    /**
     * 切换会话的审批策略，给模型一条通知，排进下一步、不唤醒。与生效的策略相同时不写。要声明 `permissions.set`。记下调用方插件；
     * 子 agent 的会话报 `agent/subagent-session`。
     */
    'setPolicy': { kind: 'call'; args: [sessionId: string, policy: ApprovalPolicy]; output: void }
    /**
     * 为 `execution`（进行中的工具调用的 token）申请一次批准，记下 `approval/asked` 与 `approval/decided`。
     * `reason` 记在 asked 里，`displayReason` 只给界面（`{en, zh-CN, …}`）。审批策略是 never 或「替我审批」的会话直接拒绝、
     * 不弹卡；其余经 `approval/request` 作答，没有应答时是 `unavailable`；这一轮被取消时是 `cancelled`。调用已经结束或 token 不对时报错。
     */
    'request': { kind: 'call'; args: [execution: string, reason: string | null, displayReason: JsonValue | null]; output: ApprovalOutcome }
  }
  /**
   * 消息来源（SDK 的 `ctx.messageFeeds`）：插件把自己掌握的消息交给收来源的插件（主动助理）。没有插件收时不可用。外部应用的
   * 进程里不提供。
   */
  'messageFeeds': {
    /**
     * 登记一个来源，随这项注册撤销。id 不合法、已被占用、留给收来源的插件时报 `message-feeds/invalid-id`、
     * `message-feeds/duplicate`、`message-feeds/reserved`。
     */
    'register': { kind: 'register'; args: [feed: MessageFeedDeclaration]; output: void; callback: { input: MessageFeedCall; output: JsonValue } }
  }
  /**
   * 会话的工作目录（0.12 的 `ctx.workingDirectory`），与界面切换目录同一条路径。可以操作任意会话。错误码同界面：会话不存在或写不了
   * 时 `ftai-sessions/not-live`，目录不对时 `ftai-sessions/invalid-directory`。
   */
  'workingDirectory': {
    /** 当前目录，不做 IO。 */
    'get': { kind: 'call'; args: [sessionId: string]; output: string }
    /** 确认当前目录还在并返回它；不在了时退回会话的项目目录并告诉模型。 */
    'ensure': { kind: 'call'; args: [sessionId: string]; output: string }
    /** 换目录，返回真实路径：相对路径按当前目录解析，必须是已有的目录。写进会话并告诉模型，已经在跑的命令留在原来的目录。 */
    'set': { kind: 'call'; args: [sessionId: string, path: string]; output: string }
    /** 没有指定目录的会话用的默认目录。 */
    'defaultDirectory': { kind: 'call'; args: []; output: string }
  }
  /** 工作区登记（0.12 的 `ctx.workspaceRegistry`），与界面同一份登记、同一条路径。 */
  'workspaceRegistry': {
    /**
     * 为已有的目录登记工作区，或取回已登记的同一目录（按真实路径）。`title` 只在新建时用，不给时取目录名。路径不对时报
     * `workspace/invalid-path`。
     */
    'create': { kind: 'call'; args: [path: string, title: string | null]; output: Workspace }
    'get': { kind: 'call'; args: [id: string]; output: Workspace | null }
    /** 按显示顺序。 */
    'list': { kind: 'call'; args: []; output: Array<Workspace> }
    /** 撤销登记，目录与会话日志都不动；不认识的 id 返回 false。 */
    'delete': { kind: 'call'; args: [id: string]; output: boolean }
    /**
     * 在显示顺序里移动：给了锚点就放到它前面，不给就放到最后。返回整个顺序。没有这个工作区或锚点时报 `workspace/order-invalid`，
     * 说明就是那个 id。
     */
    'insertBefore': { kind: 'call'; args: [id: string, before: string | null]; output: Array<string> }
    /**
     * 归档，同时取消置顶：不带 `stopActivity` 时先问 `workspace/session-activity`，有工作就什么都不写、返回这些工作；带上时先写
     * 归档，再发 `workspace/session-stop`。已归档的直接返回空。没有这个会话时报 `session/not-found`。
     */
    'archiveSession': { kind: 'call'; args: [sessionId: string, stopActivity: boolean]; output: Array<SessionActivity> }
    'unarchiveSession': { kind: 'call'; args: [sessionId: string]; output: void }
    /** 置顶，排到最前。已归档的报 `workspace/session-archived`，没有这个会话时报 `session/not-found`。 */
    'pinSession': { kind: 'call'; args: [sessionId: string]; output: void }
    'unpinSession': { kind: 'call'; args: [sessionId: string]; output: void }
    /** 按真实路径找工作区；路径不存在时报 `workspace/invalid-path`，目录没有登记时为 null。不写登记。 */
    'resolveByPath': { kind: 'call'; args: [path: string]; output: Workspace | null }
    /** 归档集，按归档的先后。 */
    'archivedSessionIds': { kind: 'call'; args: []; output: Array<string> }
    /** 置顶集，最近置顶的在前。 */
    'pinnedSessionIds': { kind: 'call'; args: []; output: Array<string> }
  }
  /** 会话的 Goal（0.12 的 `ctx.goals`），与界面同一条路径。错误码同 0.12 的 `GoalErrorCode`。可以操作任意会话，只有 `create` 拒绝子 agent 的会话。 */
  'goals': {
    /** 当前的 Goal；没有 Goal 或没有这个会话时为 null。 */
    'get': { kind: 'call'; args: [sessionId: string]; output: GoalView | null }
    /** 创建并激活，会话空闲时随即开始第一轮（同界面）。已完成的 Goal 可以被取代，其余阶段的报 `GOAL_ALREADY_EXISTS`。 */
    'create': { kind: 'call'; args: [sessionId: string, request: GoalCreateRequest]; output: GoalView }
    /** 改目标和（或）轮数上限，阶段不变；激活着的 Goal 随即接着排轮次。 */
    'edit': { kind: 'call'; args: [sessionId: string, at: GoalRef, request: GoalEditRequest]; output: GoalView }
    /** 暂停并解除激活，停下正在跑的这一轮（不论是不是 Goal 的一轮，同界面）。 */
    'pause': { kind: 'call'; args: [sessionId: string, at: GoalRef]; output: GoalView }
    /** 继续暂停或受阻的 Goal，或重新激活进行中但未激活的，会话空闲时随即开始下一轮。 */
    'resume': { kind: 'call'; args: [sessionId: string, at: GoalRef]; output: GoalView }
    /** 标记完成并解除激活，不停下正在跑的这一轮。 */
    'complete': { kind: 'call'; args: [sessionId: string, at: GoalRef]; output: GoalView }
    /** 标记受阻并解除激活，不停下正在跑的这一轮。 */
    'block': { kind: 'call'; args: [sessionId: string, at: GoalRef, reason: GoalBlockReason]; output: GoalView }
    /** 清除并解除激活，不停下正在跑的这一轮。返回清除的标记，修订号比清除的那个大一。 */
    'clear': { kind: 'call'; args: [sessionId: string, at: GoalRef]; output: GoalRef }
    /** 只解除激活，不改阶段与修订，排着的一轮撤下。没有当前的 Goal 时为 null。 */
    'disarm': { kind: 'call'; args: [sessionId: string]; output: GoalView | null }
  }
  /**
   * 已安排的任务（0.12 的 `ctx.schedule`），与界面同一条路径。任务是宿主级的：可以往任意会话排任务，`catalog` 能看全部会话的。
   * 请求与结果按 JSON 传，类型在 SDK 里，由定时插件的边界类型生成。输入不合规时错误码同 0.12 的 `ScheduleInputError`。
   */
  'schedule': {
    /** 建一个绑定到会话的任务，不打开会话。 */
    'create': { kind: 'call'; args: [sessionId: string, request: JsonValue]; output: JsonValue }
    /** 会话里进行中的任务，按存储顺序。 */
    'list': { kind: 'call'; args: [sessionId: string]; output: JsonValue }
    /** 全部任务（各种状态）连同绑定的会话。 */
    'catalog': { kind: 'call'; args: []; output: JsonValue }
    /** 发送记录的一页，从新到旧。 */
    'history': { kind: 'call'; args: [request: JsonValue]; output: JsonValue }
    /** 删除一个任务，已经排进会话的消息不动。 */
    'delete': { kind: 'call'; args: [request: JsonValue]; output: JsonValue }
    /** 先核对再修改：给出的名字、指令与时间替换原来的。 */
    'update': { kind: 'call'; args: [request: JsonValue]; output: JsonValue }
  }
  /**
   * 上下文压缩（0.12 的 `ctx.compaction`）。调用方中止时压缩收到取消，照常写下带错误的 `compaction/end`。失败的错误码是
   * `compaction/busy`、`compaction/cancelled`、`compaction/changed`、`compaction/summary`、`compaction/commit`。
   */
  'compaction': {
    /**
     * 会话空闲时压缩一次，阈值以下也压（同手动压缩）：期间的发送排进队列，结束后接着跑。没有可压的历史时为 null。
     * `sourceCommandId` 记进压缩事件；这里不写命令事件。
     */
    'compactNow': { kind: 'call'; args: [sessionId: string, sourceCommandId: string | null]; output: CompactionResult | null }
    /** 按触发原因判断要不要压缩（同每步开始前的压力与超窗恢复），没有压缩时为 null。真的要摘要时要在进行中的一轮里。 */
    'compactIfNeeded': { kind: 'call'; args: [sessionId: string, trigger: CompactionTrigger]; output: CompactionResult | null }
  }
  /** 子 agent（0.12 的 `ctx.subagents`）：与委派工具同一条路径，深度、并发上限、权限与审批都一样。提供者固定为 `spawn`、`fork`。 */
  'subagents': {
    /** 提供者的名字。 */
    'list': { kind: 'call'; args: []; output: Array<string> }
    /**
     * 在任意父会话下起一个子 agent：先给一条 `started`，子 agent 结算时给 `settled`，之后流结束。丢掉流不影响子 agent。
     * 失败码：`NO_PROVIDER`、`DUPLICATE_CHILD`、`ACTIVATION_LIMIT_REACHED`、`ACTIVATION_CLOSING`、`SUBAGENT_DEPTH`、
     * `agent/session-not-found`、`agent/session-archived`。
     */
    'startActivation': { kind: 'stream'; args: [spec: SubagentActivationRequest]; output: SubagentActivationFrame }
    /** 停下并放开这一段常驻（0.12 的 `activation.dispose`）：`runId` 对不上（已经结算、后来又续上了）时什么也不做。结算之后才答复。 */
    'disposeActivation': { kind: 'call'; args: [childId: string, runId: string]; output: void }
    /**
     * 发消息给直接的子 agent（不常驻时按描述符冷恢复），或常驻的子 agent 发给直接的父 agent。返回消息 id。
     * 失败码：`UNAUTHORIZED`、`NOT_RESUMABLE`、`PARENT_UNAVAILABLE`、`ACTIVATION_LIMIT_REACHED`、`ACTIVATION_CLOSING`。
     */
    'sendMessage': { kind: 'call'; args: [sender: string, target: string, content: Array<UserContent>]; output: string }
    /** 打断一个常驻的子 agent 当前的这一轮：队列留着，它的子 agent 继续跑；不常驻时什么也不做。权限不对时报 `UNAUTHORIZED`。 */
    'interrupt': { kind: 'call'; args: [target: string, authority: SubagentInterruptAuthority]; output: void }
    /** 这个会话记下的直接的子 agent，按记下的先后，不含分叉继承的。没有这个会话时报 `agent/session-not-found`。 */
    'listChildren': { kind: 'call'; args: [parent: string]; output: Array<SubagentCatalogEntry> }
    /** 这个会话下面整棵树，前序。读不出来的分支给一行 `diagnostic`。没有这个会话时报 `agent/session-not-found`。 */
    'listDescendants': { kind: 'call'; args: [root: string]; output: Array<SubagentDescendantEntry> }
    /** 等这个会话下面在进展的子孙停下，不取消它们；停着等下一次唤醒的不等。结论是有没有等过。 */
    'waitForChildren': { kind: 'call'; args: [parent: string]; output: boolean }
  }
  /**
   * 后台任务（0.12 的 `ctx.jobs`）。工作跑在插件进程里，宿主登记任务、发控制信号；`caller` 是读取方的会话，同 0.12：归属会话的
   * 任务只有那个会话读得到，不给 `caller` 时只看得到不归属会话的。
   */
  'jobs': {
    /**
     * 留下一个任务：先给一条 `started` 带 id，`commit` 之后才可见；之后每次有人要它停下给一条 `cancel`，任务结束时流结束。
     * `commit` 之前丢掉流时什么也不留；之后丢掉流（插件进程退出）时任务按失败结束。每个插件同时最多 10 个，超出时报
     * `job/limit-reached`；归属的会话不存在时报 `agent/session-not-found`。
     */
    'start': { kind: 'stream'; args: [declaration: JobDeclaration]; output: JobControl }
    /**
     * 任务登记完成，从此可见；之前写下的输出与进度随之可见。只有开始它的插件能调用（`append`、`updateProgress`、`reportSpill`、
     * `finish` 同样），别的插件报 `job/not-producer`。
     */
    'commit': { kind: 'call'; args: [id: string]; output: void }
    /** 追加一段输出（空的丢掉）。结束之后的写入丢掉。到达即生效，不用等答复。 */
    'append': { kind: 'call'; args: [id: string, text: string, options: JobAppendOptions | null]; output: void }
    /** 换掉进度行。结束之后的写入丢掉。 */
    'updateProgress': { kind: 'call'; args: [id: string, line: string]; output: void }
    /** 每个输出来源现在存着完整输出的文件，按来源顺序，没有时为 null。 */
    'reportSpill': { kind: 'call'; args: [id: string, paths: Array<string | null>]; output: void }
    /** 给出结局。第一次算数，之后的忽略；不是终态报 `invalid_params`。 */
    'finish': { kind: 'call'; args: [id: string, outcome: JobOutcome]; output: void }
    /** 看得到的任务，按登记的先后。 */
    'list': { kind: 'call'; args: [caller: string | null]; output: Array<JobView> }
    /** 没有这个任务报 `job/not-found`，归属别的会话报 `job/foreign`（`read`、`readAt`、`kill`、`wait`、`remove` 同样）。 */
    'get': { kind: 'call'; args: [id: string, caller: string | null]; output: JobView }
    /** 消费式读取：给上次读到之后的，结束后第一次读取带上结果。 */
    'read': { kind: 'call'; args: [id: string, caller: string | null]; output: JobRead }
    /** 从字节偏移 `from` 读留着的输出，不影响消费式读取的位置。 */
    'readAt': { kind: 'call'; args: [id: string, from: number, caller: string | null]; output: JobOutputRead }
    /** 请求停下；结束后的状态说明带上 `reason`。 */
    'kill': { kind: 'call'; args: [id: string, caller: string | null, reason: string | null]; output: KillOutcome }
    /** 等到结束或过了 `timeoutMs`（到时任务照常在跑），返回那时的快照。 */
    'wait': { kind: 'call'; args: [id: string, timeoutMs: number, caller: string | null]; output: JobView }
    /** 移除一个已经结束的任务；还没结束时报 `job/still-running`。 */
    'remove': { kind: 'call'; args: [id: string, caller: string | null]; output: void }
    /** 任务的事件。`owner` 给出时只给这个会话的与不归属会话的任务。丢掉流即退订。 */
    'events': { kind: 'stream'; args: [owner: string | null]; output: JobEvent }
  }
  /** 向用户提问（0.12 的 `ctx.userQuestions`），与模型的 `ask_user_question` 同一条路：先过 `user-questions/request`，最后到界面的卡片。 */
  'userQuestions': {
    /**
     * 提问并等回答，给出一条就结束。丢掉流（插件中止或插件进程退出）时提问撤回。错误码：`EMPTY_QUESTIONS`、`BAD_INTENT`、
     * `CALLER_NOT_LIVE`、`DELEGATED_CALLER`、`ASK_CANCELLED`（用户关掉了）、`NO_PROVIDER`（没有人应答）。
     */
    'ask': { kind: 'stream'; args: [request: AskUserQuestionRequestEvent]; output: AskUserQuestionAnswer }
    /** 回答一个正在等待的提问，界面的卡片撤回。这个提问不在等了时为 false；没有逐个回答每个问题时报 `BAD_ANSWER`。 */
    'answer': { kind: 'call'; args: [sessionId: string, callId: string, answer: AskUserQuestionAnswer]; output: boolean }
  }
  /** 抓取（0.12 的 `ctx.web.fetch`），与 `web_fetch` 工具同一套地址校验与上限；搜索在 `webSearch`。 */
  'web': {
    /** 抓一个地址。非 2xx 也是结果；失败的错误码同 `web_fetch`（`WEB_*`）。 */
    'fetch': { kind: 'call'; args: [request: WebFetchRequest]; output: WebFetchResult }
  }
  /** 搜索（SDK 的 `ctx.web.search`）。不是单独的 `ctx` 服务：实现在搜索插件里，抓取在抓取插件里。 */
  'webSearch': {
    /**
     * 用当前登录的 FtAi 账号搜一次，消耗用户的额度，与 `web_search` 工具相同。没有登录时报 `WEB_PROVIDER_CREDENTIAL_MISSING`，其余失败报
     * `WEB_PROVIDER_ERROR`。
     */
    'search': { kind: 'call'; args: [request: WebSearchRequest]; output: WebSearchResult }
  }
  /** Skill（0.12 的 `ctx.skills`）：与模型看到的同一份，受用户的开关管。`cwd` 不给时没有项目里的。 */
  'skills': {
    /** 生效的 Skill，按名字排好。 */
    'list': { kind: 'call'; args: [cwd: string | null]; output: Array<SkillSummary> }
    /** 同 `list`，另外说明这次是不是全部读到了。 */
    'snapshot': { kind: 'call'; args: [cwd: string | null]; output: SkillCatalogSnapshot }
    /** 加载生效的那个同名 Skill；没有时为 null。 */
    'get': { kind: 'call'; args: [name: string, cwd: string | null]; output: SkillDefinition | null }
    /**
     * 注册一个 Skill：进模型的 Skill 目录、用户的开关与管理页，随这项注册撤销。优先级在项目的之后、用户的之前。
     * 错误码：`SKILL_INVALID`、`SKILL_DUPLICATE`（已有插件注册了同名的）。
     */
    'register': { kind: 'register'; args: [skill: SkillRegistration]; output: void }
  }
  /** 命令表（0.12 的 `ctx.commands`）：插件给用户用的斜杠命令，界面并进输入框的斜杠建议。 */
  'commands': {
    /**
     * 注册一条命令，经回调执行。`agent` 给出时只对这个 agent 生效，盖住同名的全局命令。同一层里重名报 `COMMAND_DUPLICATE`，
     * 名字或说明不对报 `COMMAND_INVALID`。
     */
    'register': { kind: 'register'; args: [agent: string | null, definition: CommandRegistration]; output: void; callback: { input: CommandRun; output: CommandResult } }
    /** 这个会话看得到的命令，按名字排好。 */
    'list': { kind: 'call'; args: [sessionId: string]; output: Array<CommandDescriptor> }
    /** 这个会话看得到的一条命令的描述，不含处理函数；没有时为 null。 */
    'find': { kind: 'call'; args: [sessionId: string, name: string]; output: CommandDescriptor | null }
    /**
     * 解析一行斜杠命令并执行，不交给模型；前后记 `command/run` 与 `command/done`。不是命令或没有这条命令时为 null。处理函数失败报
     * `COMMAND_FAILED`；没有这个会话报 `agent/session-not-found`。
     */
    'execute': { kind: 'call'; args: [sessionId: string, line: string]; output: CommandExecution | null }
  }
  /** 权限预设（0.12 的 `ctx.permissionPresets`）：读预设表与会话当前的预设，切换会话的预设。 */
  'permissionPresets': {
    /** 可以切换到的预设名，按声明顺序。 */
    'names': { kind: 'call'; args: []; output: Array<string> }
    /** 预设目录。 */
    'catalog': { kind: 'call'; args: []; output: PermissionCatalog }
    /** 新会话的默认预设。 */
    'defaultPreset': { kind: 'call'; args: []; output: string }
    /** 会话当前的预设；开关对不上任何预设时是 `custom`。没有这个会话报 `agent/session-not-found`。 */
    'current': { kind: 'call'; args: [sessionId: string]; output: string }
    /** 预设的沙箱模式与审批策略；未知的预设报 `permission/unknown-preset`。 */
    'resolve': { kind: 'call'; args: [name: string]; output: PresetSpec }
    /** 目录里的一项，也收 `custom`；未知的预设报 `permission/unknown-preset`。 */
    'optionOf': { kind: 'call'; args: [name: string]; output: PresetOption }
    /**
     * 切换会话的预设，与界面同一条路径，下一次工具派发起生效；记下调用方插件。要声明 `permissions.set`。任意会话都能收紧或切到别的
     * 预设；切到完全访问还要声明 `permissions.full-access` 并经用户按插件授权（没授权时问桌面端的用户，最多等 60 秒），用户拒绝、
     * 超时或桌面端没开时报 `permission/full-access-not-allowed`、会话不动，会话本来就是完全访问时照常。未知的预设报
     * `permission/unknown-preset`，子 agent 的会话报 `agent/subagent-session`。
     */
    'set': { kind: 'call'; args: [sessionId: string, name: string]; output: void }
  }
  /** 沙箱策略（0.12 的 `ctx.sandboxPolicy`）：只读。写文件用 `ctx.fs`，跑命令用 `ctx.shell`，宿主围住。 */
  'sandboxPolicy': {
    /**
     * 解析一次调用的策略：带 `execution` 时是这次工具调用定下的模式，带 `sessionId` 时是会话的，都不带时是部署默认。不收调用方传的模式。
     * `execution` 不是进行中的调用报 `invalid_params`，两者指向不同的会话同样；没有这个会话报 `agent/session-not-found`。
     */
    'resolve': { kind: 'call'; args: [request: SandboxPolicyRequest]; output: SandboxExecutionPolicy }
    /** 会话记下的沙箱模式，不套默认；没有记录时为 null。没有这个会话报 `agent/session-not-found`。 */
    'overrideOf': { kind: 'call'; args: [sessionId: string]; output: SandboxMode | null }
    /** 部署默认的沙箱模式。 */
    'defaultMode': { kind: 'call'; args: []; output: SandboxMode }
    /** 没有会话目录时的工作区根。 */
    'workspaceRoot': { kind: 'call'; args: []; output: string }
  }
  /** 把命令围进沙箱（0.12 的 `ctx.sandbox`）：只包启动参数，由调用方自己起进程。 */
  'sandbox': {
    /** 包好的启动参数。完全访问与相对的工作区根报 `invalid_params`；这个平台没有可用的运行器（Windows 现状）报 `SANDBOX_UNAVAILABLE`，绝不回退成不围。 */
    'confine': { kind: 'call'; args: [argv: Array<string>, policy: SandboxPolicy]; output: ConfinedArgv }
  }
  /**
   * 在沙箱里跑命令（0.12 的 `ctx.shell`）。不收调用方的策略：带 `execution` 时按这次工具调用定下的模式，不带时按部署默认的模式（插件自己的命令），都断网。不弹审批：带调用的在工具入口已经审过。
   * 环境变量去掉凭据、上限 10 分钟，同核心的 bash。
   */
  'shell': {
    /** 补齐工作目录、时限与到时策略。时限不是正数报 `invalid_params`，超过 10 分钟按 10 分钟。 */
    'resolve': { kind: 'call'; args: [request: ShellCommandRequest]; output: ShellCommandSpec }
    /**
     * 起命令：先给一条 `started`，结束时给一条 `finished`。丢掉流（插件中止、停用或插件进程退出）即停下。命令规则禁止时报 `COMMAND_FORBIDDEN`，
     * 读不了规则报 `COMMAND_RULES_UNREADABLE`，没有可用的运行器报 `SANDBOX_UNAVAILABLE`，都不起进程。
     */
    'execute': { kind: 'stream'; args: [spec: ShellCommandSpec]; output: ShellFrame }
    /** 读上一次读取之后的输出。命令已经结束时报 `shell/not-running`：剩下的在 `finished` 里。 */
    'readOutput': { kind: 'call'; args: [id: string]; output: ShellProcessRead }
    /** 停下命令，返回是否这次停下的；已经结束时为否。 */
    'kill': { kind: 'call'; args: [id: string]; output: boolean }
  }
  /**
   * FTShare 访问令牌（见 docs/plugins/capabilities.md）。要声明危险能力 `ftshare.token`，还要用户按插件授权：插件第一次调用时问桌面端的
   * 用户（仅允许本次、始终允许此插件、拒绝），最多等 60 秒；授权按插件与 FtAi 用户记，换用户登录时重新问。没授权、用户拒绝、超时或
   * 桌面端没开时报 `ftshare/not-allowed`，未登录报 `ftshare/signed-out`，取令牌失败报 `ftshare/unavailable`。一方插件声明即可、不要
   * 授权；不归属插件的调用（经 `agent.ctx`）一律 `ftshare/not-allowed`。
   */
  'ftshare': {
    /** 当前用户的令牌，至少还有一半的有效期；同一用户与主体在一枚令牌的前一半有效期内多次调用给同一枚。 */
    'accessToken': { kind: 'call'; args: []; output: FtshareAccessToken }
  }
  /**
   * 凭据（0.12 的 `ctx.credentials`），按插件隔离：记录与 `set`、`unset` 只在调用方插件自己的空间里；`resolve`、`describe` 先查自己的空间，
   * 再查插件进程的启动环境，别人保管的（FtAi 里配的、别的插件存的、0.12 留下的）要先声明 `credentials.shared`（没声明时报
   * `plugin/capability-not-declared`），再经用户在界面上允许才读得到，没允许时按没配置答。一方插件读别人保管的不要允许。隔离只在接口这一层：插件进程里的插件之间没有隔离。不归属插件的调用（经 `agent.ctx`）报 `forbidden`。
   */
  'credentials': {
    /** 解析一个引用；没有配置或没有允许时为 null。引用名不合文法报 `invalid_params`。 */
    'resolve': { kind: 'call'; args: [reference: string]; output: ResolvedCredential | null }
    /** 描述一个引用，不含值；同 `resolve` 的分层与允许。 */
    'describe': { kind: 'call'; args: [reference: string]; output: CredentialInfo }
    /** 存进调用方自己的空间；空值报 `invalid_params`（用 `unset`）。 */
    'set': { kind: 'call'; args: [reference: string, value: string]; output: void }
    /** 从调用方自己的空间删掉；本来就没有时什么也不做。 */
    'unset': { kind: 'call'; args: [reference: string]; output: void }
    /** 读调用方自己的一条记录（`<scope>/<id>`）；没有时为 null。 */
    'readRecord': { kind: 'call'; args: [key: string]; output: JsonValue | null }
    'describeRecord': { kind: 'call'; args: [key: string]; output: CredentialRecordInfo }
    /** 调用方自己的全部记录，按地址排好。 */
    'listRecords': { kind: 'call'; args: []; output: Array<CredentialRecordEntry> }
    /**
     * 串行化的读—改—写：先给 `current`，等调用方以 `commitRecord` 交回（上限 30 秒，超时报 `credentials/modify-timeout`），
     * 写下后给 `settled`。丢掉流时什么也不写。
     */
    'modifyRecord': { kind: 'stream'; args: [key: string]; output: CredentialModifyFrame }
    /** 交回 `modifyRecord` 的结论：null 表示不改。租约不是调用方的或已经过期报 `credentials/lease-expired`。 */
    'commitRecord': { kind: 'call'; args: [lease: string, record: JsonValue | null]; output: void }
    /** 删掉调用方自己的一条记录；本来就没有时什么也不做。 */
    'deleteRecord': { kind: 'call'; args: [key: string]; output: void }
    /** 调用方读得到的凭据变了：自己空间里的写入，别人保管、它读得到的引用的写入，允许与撤销。丢掉流即退订。 */
    'updates': { kind: 'stream'; args: []; output: CredentialUpdate }
  }
  /** 启停插件（0.12 的 `ctx.loader`，FtAi 没有条目树，只开放开关）。与插件页同一条路径，开关记进 `disabled.json`，重启后保持。 */
  'loader': {
    /** 交给插件进程的插件与只有界面一半的插件（含停用的）。 */
    'list': { kind: 'call'; args: []; output: Array<LoaderEntry> }
    /**
     * 启用或停用一个插件，两半连同绑在这一行上的核心插件一起。先答复再做（插件可以停自己），结果看 `list()`；没有这个插件报 `unknown_plugin`，
     * 必达通道报 `always_on`，宿主没有插件目录报 `unmanaged`。
     */
    'setEnabled': { kind: 'call'; args: [name: string, enabled: boolean]; output: void }
  }
}

/** 服务名 → SDK 是否另包一层、各方法的交互方式；运行时据此建代理与路由。 */
export const HOST_SERVICES = {
  'tools': { wrapped: true, methods: { 'register': 'register', 'restrict': 'register', 'describe': 'register', 'guard': 'register', 'get': 'call', 'schemas': 'call', 'executionMode': 'call', 'execute': 'call' } },
  'systemPrompt': { wrapped: true, methods: { 'section': 'register', 'context': 'register', 'suppressRuntimeContext': 'register', 'tools': 'register', 'variable': 'register', 'assemble': 'call', 'refreshContext': 'call' } },
  'pluginRemote': { wrapped: true, methods: { 'mount': 'register' } },
  'sessions': { wrapped: true, methods: { 'appendPluginRecord': 'call', 'events': 'call', 'header': 'call', 'surface': 'call', 'seq': 'call', 'prepare': 'call', 'enter': 'call', 'announce': 'call', 'release': 'call', 'fork': 'call', 'flush': 'call', 'lifecycle': 'call', 'append': 'call', 'requestHeader': 'call', 'requestContext': 'call', 'deriveMessages': 'call', 'deriveEventMessage': 'call', 'registerMessageProjection': 'register' } },
  'agentPresets': { wrapped: true, methods: { 'list': 'call', 'presetOf': 'call', 'select': 'call', 'register': 'register' } },
  'sessionPersistence': { wrapped: true, methods: { 'list': 'call', 'stat': 'call', 'read': 'call' } },
  'agents': { wrapped: true, methods: { 'create': 'call', 'resume': 'call', 'dispose': 'call', 'list': 'call', 'roots': 'call', 'isOwnedBy': 'call' } },
  'turn': { wrapped: true, methods: { 'send': 'call', 'cancel': 'call', 'status': 'call', 'whenIdle': 'call', 'options': 'call', 'inbox': 'call', 'spliceInbox': 'call', 'removeFromInbox': 'call', 'replaceInInbox': 'call', 'clearInbox': 'call', 'maintain': 'stream' } },
  'agentDefaultModel': { wrapped: false, methods: { 'currentSelection': 'call', 'saveSelection': 'call' } },
  'fs': { wrapped: true, methods: { 'resolve': 'call', 'stat': 'call', 'readBytes': 'call', 'writeBytes': 'call', 'lstat': 'call', 'readText': 'call', 'readTextChunk': 'call', 'readByteRange': 'call', 'listDir': 'call', 'editText': 'call' } },
  'fsWatch': { wrapped: true, methods: { 'watch': 'stream' } },
  'attachments': { wrapped: true, methods: { 'imageLimits': 'call', 'validateImage': 'call', 'saveImages': 'call', 'saveImage': 'call', 'readImage': 'call', 'imageHostPath': 'call', 'readImageRequest': 'call', 'saveFile': 'call', 'uploadFile': 'stream', 'appendFile': 'call', 'finishFile': 'call', 'readFileChunk': 'call', 'fileHostPath': 'call' } },
  'llm': { wrapped: true, methods: { 'registerRoute': 'register', 'registerAdapter': 'register', 'replaceAdapterRoutes': 'call', 'listProviders': 'call', 'listModels': 'call', 'registerConfigurableProviders': 'register', 'replaceConfigurableProviders': 'call', 'listConfigurableProviders': 'call', 'registerModelDiscovery': 'register', 'discoverModels': 'call', 'providerRetryPolicy': 'call', 'imageRequestPricing': 'call', 'fileRequestText': 'call', 'resolveCallConfig': 'call', 'bindCall': 'call', 'configureBoundCall': 'call', 'streamPrepared': 'stream', 'resolveModelInfo': 'call', 'stream': 'stream' } },
  'approval': { wrapped: true, methods: { 'config': 'call', 'overrideOf': 'call', 'setPolicy': 'call', 'request': 'call' } },
  'messageFeeds': { wrapped: true, methods: { 'register': 'register' } },
  'workingDirectory': { wrapped: false, methods: { 'get': 'call', 'ensure': 'call', 'set': 'call', 'defaultDirectory': 'call' } },
  'workspaceRegistry': { wrapped: true, methods: { 'create': 'call', 'get': 'call', 'list': 'call', 'delete': 'call', 'insertBefore': 'call', 'archiveSession': 'call', 'unarchiveSession': 'call', 'pinSession': 'call', 'unpinSession': 'call', 'resolveByPath': 'call', 'archivedSessionIds': 'call', 'pinnedSessionIds': 'call' } },
  'goals': { wrapped: true, methods: { 'get': 'call', 'create': 'call', 'edit': 'call', 'pause': 'call', 'resume': 'call', 'complete': 'call', 'block': 'call', 'clear': 'call', 'disarm': 'call' } },
  'schedule': { wrapped: true, methods: { 'create': 'call', 'list': 'call', 'catalog': 'call', 'history': 'call', 'delete': 'call', 'update': 'call' } },
  'compaction': { wrapped: true, methods: { 'compactNow': 'call', 'compactIfNeeded': 'call' } },
  'subagents': { wrapped: true, methods: { 'list': 'call', 'startActivation': 'stream', 'disposeActivation': 'call', 'sendMessage': 'call', 'interrupt': 'call', 'listChildren': 'call', 'listDescendants': 'call', 'waitForChildren': 'call' } },
  'jobs': { wrapped: true, methods: { 'start': 'stream', 'commit': 'call', 'append': 'call', 'updateProgress': 'call', 'reportSpill': 'call', 'finish': 'call', 'list': 'call', 'get': 'call', 'read': 'call', 'readAt': 'call', 'kill': 'call', 'wait': 'call', 'remove': 'call', 'events': 'stream' } },
  'userQuestions': { wrapped: true, methods: { 'ask': 'stream', 'answer': 'call' } },
  'web': { wrapped: true, methods: { 'fetch': 'call' } },
  'webSearch': { wrapped: true, methods: { 'search': 'call' } },
  'skills': { wrapped: true, methods: { 'list': 'call', 'snapshot': 'call', 'get': 'call', 'register': 'register' } },
  'commands': { wrapped: true, methods: { 'register': 'register', 'list': 'call', 'find': 'call', 'execute': 'call' } },
  'permissionPresets': { wrapped: false, methods: { 'names': 'call', 'catalog': 'call', 'defaultPreset': 'call', 'current': 'call', 'resolve': 'call', 'optionOf': 'call', 'set': 'call' } },
  'sandboxPolicy': { wrapped: true, methods: { 'resolve': 'call', 'overrideOf': 'call', 'defaultMode': 'call', 'workspaceRoot': 'call' } },
  'sandbox': { wrapped: true, methods: { 'confine': 'call' } },
  'shell': { wrapped: true, methods: { 'resolve': 'call', 'execute': 'stream', 'readOutput': 'call', 'kill': 'call' } },
  'ftshare': { wrapped: false, methods: { 'accessToken': 'call' } },
  'credentials': { wrapped: true, methods: { 'resolve': 'call', 'describe': 'call', 'set': 'call', 'unset': 'call', 'readRecord': 'call', 'describeRecord': 'call', 'listRecords': 'call', 'modifyRecord': 'stream', 'commitRecord': 'call', 'deleteRecord': 'call', 'updates': 'stream' } },
  'loader': { wrapped: false, methods: { 'list': 'call', 'setEnabled': 'call' } },
} as const satisfies {
  [Service in keyof HostServices]: {
    wrapped: boolean
    methods: { [Method in keyof HostServices[Service]]: HostServices[Service][Method] extends { kind: infer Kind } ? Kind : never }
  }
}

/** 新对话的默认模型（0.12 的 `ctx.agentDefaultModel`）。 */
export interface AgentDefaultModelApi {
  /** 当前的默认模型；没有时为 null。 */
  currentSelection(signal?: AbortSignal): Promise<DefaultModelSelection | null>
  /** 改默认模型，新对话从此用它；模型不可用时报错。 */
  saveSelection(selection: DefaultModelSelection, signal?: AbortSignal): Promise<void>
}

/**
 * 会话的工作目录（0.12 的 `ctx.workingDirectory`），与界面切换目录同一条路径。可以操作任意会话。错误码同界面：会话不存在或写不了
 * 时 `ftai-sessions/not-live`，目录不对时 `ftai-sessions/invalid-directory`。
 */
export interface WorkingDirectoryApi {
  /** 当前目录，不做 IO。 */
  get(sessionId: string, signal?: AbortSignal): Promise<string>
  /** 确认当前目录还在并返回它；不在了时退回会话的项目目录并告诉模型。 */
  ensure(sessionId: string, signal?: AbortSignal): Promise<string>
  /** 换目录，返回真实路径：相对路径按当前目录解析，必须是已有的目录。写进会话并告诉模型，已经在跑的命令留在原来的目录。 */
  set(sessionId: string, path: string, signal?: AbortSignal): Promise<string>
  /** 没有指定目录的会话用的默认目录。 */
  defaultDirectory(signal?: AbortSignal): Promise<string>
}

/** 权限预设（0.12 的 `ctx.permissionPresets`）：读预设表与会话当前的预设，切换会话的预设。 */
export interface PermissionPresetsApi {
  /** 可以切换到的预设名，按声明顺序。 */
  names(signal?: AbortSignal): Promise<Array<string>>
  /** 预设目录。 */
  catalog(signal?: AbortSignal): Promise<PermissionCatalog>
  /** 新会话的默认预设。 */
  defaultPreset(signal?: AbortSignal): Promise<string>
  /** 会话当前的预设；开关对不上任何预设时是 `custom`。没有这个会话报 `agent/session-not-found`。 */
  current(sessionId: string, signal?: AbortSignal): Promise<string>
  /** 预设的沙箱模式与审批策略；未知的预设报 `permission/unknown-preset`。 */
  resolve(name: string, signal?: AbortSignal): Promise<PresetSpec>
  /** 目录里的一项，也收 `custom`；未知的预设报 `permission/unknown-preset`。 */
  optionOf(name: string, signal?: AbortSignal): Promise<PresetOption>
  /**
   * 切换会话的预设，与界面同一条路径，下一次工具派发起生效；记下调用方插件。要声明 `permissions.set`。任意会话都能收紧或切到别的
   * 预设；切到完全访问还要声明 `permissions.full-access` 并经用户按插件授权（没授权时问桌面端的用户，最多等 60 秒），用户拒绝、
   * 超时或桌面端没开时报 `permission/full-access-not-allowed`、会话不动，会话本来就是完全访问时照常。未知的预设报
   * `permission/unknown-preset`，子 agent 的会话报 `agent/subagent-session`。
   */
  set(sessionId: string, name: string, signal?: AbortSignal): Promise<void>
}

/**
 * FTShare 访问令牌（见 docs/plugins/capabilities.md）。要声明危险能力 `ftshare.token`，还要用户按插件授权：插件第一次调用时问桌面端的
 * 用户（仅允许本次、始终允许此插件、拒绝），最多等 60 秒；授权按插件与 FtAi 用户记，换用户登录时重新问。没授权、用户拒绝、超时或
 * 桌面端没开时报 `ftshare/not-allowed`，未登录报 `ftshare/signed-out`，取令牌失败报 `ftshare/unavailable`。一方插件声明即可、不要
 * 授权；不归属插件的调用（经 `agent.ctx`）一律 `ftshare/not-allowed`。
 */
export interface FtshareApi {
  /** 当前用户的令牌，至少还有一半的有效期；同一用户与主体在一枚令牌的前一半有效期内多次调用给同一枚。 */
  accessToken(signal?: AbortSignal): Promise<FtshareAccessToken>
}

/** 启停插件（0.12 的 `ctx.loader`，FtAi 没有条目树，只开放开关）。与插件页同一条路径，开关记进 `disabled.json`，重启后保持。 */
export interface LoaderApi {
  /** 交给插件进程的插件与只有界面一半的插件（含停用的）。 */
  list(signal?: AbortSignal): Promise<Array<LoaderEntry>>
  /**
   * 启用或停用一个插件，两半连同绑在这一行上的核心插件一起。先答复再做（插件可以停自己），结果看 `list()`；没有这个插件报 `unknown_plugin`，
   * 必达通道报 `always_on`，宿主没有插件目录报 `unmanaged`。
   */
  setEnabled(name: string, enabled: boolean, signal?: AbortSignal): Promise<void>
}

declare module 'cordis' {
  interface Context {
    /** 新对话的默认模型（0.12 的 `ctx.agentDefaultModel`）。 */
    agentDefaultModel: AgentDefaultModelApi
    /**
     * 会话的工作目录（0.12 的 `ctx.workingDirectory`），与界面切换目录同一条路径。可以操作任意会话。错误码同界面：会话不存在或写不了
     * 时 `ftai-sessions/not-live`，目录不对时 `ftai-sessions/invalid-directory`。
     */
    workingDirectory: WorkingDirectoryApi
    /** 权限预设（0.12 的 `ctx.permissionPresets`）：读预设表与会话当前的预设，切换会话的预设。 */
    permissionPresets: PermissionPresetsApi
    /**
     * FTShare 访问令牌（见 docs/plugins/capabilities.md）。要声明危险能力 `ftshare.token`，还要用户按插件授权：插件第一次调用时问桌面端的
     * 用户（仅允许本次、始终允许此插件、拒绝），最多等 60 秒；授权按插件与 FtAi 用户记，换用户登录时重新问。没授权、用户拒绝、超时或
     * 桌面端没开时报 `ftshare/not-allowed`，未登录报 `ftshare/signed-out`，取令牌失败报 `ftshare/unavailable`。一方插件声明即可、不要
     * 授权；不归属插件的调用（经 `agent.ctx`）一律 `ftshare/not-allowed`。
     */
    ftshare: FtshareApi
    /** 启停插件（0.12 的 `ctx.loader`，FtAi 没有条目树，只开放开关）。与插件页同一条路径，开关记进 `disabled.json`，重启后保持。 */
    loader: LoaderApi
  }
  interface Events {
    /** 工具注册或按 agent 的收起变了：重新读 `ctx.tools.schemas()`。观察点，没有载荷，不按 agent 过滤。 */
    'tools/change'(input: null): void
    /** 提示词段、运行环境段、变量、工具与工具提供者的注册有变化：不带载荷，监听者看到的已是变化之后的状态。 */
    'system-prompt/change'(input: null): void
    /** 模型路由、模型清单或可配置 provider 的目录变了：按 `listProviders`、`listModels`、`listConfigurableProviders` 重新取。 */
    'llm/adapters-updated'(input: null): void
    /**
     * 归档之前问会话还有什么在跑（`archiveSession` 不带 `stopActivity` 时）：调用 `next` 得到下游的工作，把自己的加在前面返回。
     * 非空就拒绝归档，什么都不写。监听者藏不住下游报的工作；超时（60 秒）、崩溃或形状不对时按它没有报（坏插件不能永远挡住归档）。
     * 登记的写入在排队，监听者里不要调用会改登记的方法，否则等到超时。
     */
    'workspace/session-activity'(input: SessionActivityRequest, next: () => Promise<Array<SessionActivity>>): Array<SessionActivity> | Promise<Array<SessionActivity>>
    /**
     * 归档之后请各方停下这个会话的工作（`archiveSession` 带 `stopActivity` 时）：归档集已经落盘，停下引起的唤醒都已被挡住。监听者
     * 同时跑，宿主都等到结束；失败或超时（30 秒）只记日志，不影响别的监听者，也不撤销归档。发出停止请求即可，不要等工作结束。
     */
    'workspace/session-stop'(input: SessionActivityRequest): void | Promise<void>
    /** Goal 的一次变更写进了会话：模型的工具、界面、插件与轮次驱动改的都算。 */
    'goal/changed'(input: GoalChanged): void
    /** 这个宿主进程是否在为 Goal 安排轮次变了（激活状态不落盘）。 */
    'goal/activation-changed'(input: GoalActivationChanged): void
    /** 已安排的任务变了（建、改、删、暂停、恢复、转移、投递）：重新读 `ctx.schedule`。观察点，没有载荷，一批变化可能合成一次。 */
    'schedule/changed'(input: null): void
    /**
     * 摘要请求失败、图片卸载也救不了时：监听者写下改动（如插件记录加消息投影）后返回 true，宿主重新计量这段范围、再请求一次；
     * 救不了就调用 `next`，默认不重试。每次压缩最多重试 3 次。超时（60 秒）或崩溃按不重试。
     */
    'compaction/summary-error'(input: CompactionSummaryError, next: () => Promise<boolean>): boolean | Promise<boolean>
    /** 一段子 agent 的常驻开始了（新建或冷恢复，工具与插件起的都算）。与 `subagent/end` 按 `runId` 成对，同一段先发它。观察点，不等答复。 */
    'subagent/start'(input: SubagentRunInfo): void
    /** 一段子 agent 的常驻结算了。观察点，不等答复。 */
    'subagent/end'(input: SubagentRunEndInfo): void
    /** Skill 可能变了（开关、安装卸载、能力包、插件注册、磁盘上的改动）：不带载荷，按 `ctx.skills` 重新读。 */
    'skills/change'(input: null): void
    /** 命令表变了（注册或撤销）：不带载荷，按 `ctx.commands.list` 重新读。不按 agent 过滤。 */
    'commands/change'(input: null): void
    /** 权限预设的目录变了（0.12 的 `permission-presets/catalog-changed`）：重新取 `permissionPresets.catalog()`。预设表是写死的，现在不会触发。 */
    'permission-presets/catalog-changed'(input: null): void
  }
}

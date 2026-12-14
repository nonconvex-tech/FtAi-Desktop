/**
 * 插件后端（宿主一半）的 SDK（docs/architecture.md「与 0.12 写法的关系」），插件经 `@ftai/plugin-sdk/host` 使用。
 * 插件后端运行在 FtAi 的 TS 插件进程里，写法与 0.12 插件相似：插件仍是 `apply(ctx, config)` 或继承服务类，`ctx.on`、
 * `ctx.effect`、`inject` 照旧（上游 `cordis`），服务名、扩展点名与参数形状沿用 0.12；只在跨进程做不到时改，改动集中在三类，
 * 对照表逐项写明：
 *
 * 1. 同步读取改为异步：如 `sessionProjections.stateOf()`、`appendPluginRecord()` 返回 Promise；
 * 2. 活对象改为句柄：事件里的 agent、会话、工具调用是按 id 驻留的句柄（同一个 id 总是同一个对象），保留 `agent.ctx`；
 * 3. 0.12 内部类型改为 SDK 类型：载荷类型由宿主的扩展点表生成（generated.ts），字段与会话格式 v4 一致。
 *
 * 宿主服务与扩展点的类型都由扩展点表生成，核心新增的服务与扩展点自动出现在这里；本文件是 SDK 以 0.12 写法另包一层的部分
 * （工具、提示词段、会话投影、agent 与它们的扩展点、给插件前端的 remote）以及 0.12 的包里常用的函数。文件、附件与模型
 * 另包的那一层在 fs.ts、attachments.ts、llm.ts，工作区登记、Goal、已安排的任务与压缩在 platform.ts，凭据在 credentials.ts。
 *
 * 单独成包是为了插件运行时只带这一层、不带 SDK 的构建工具。插件进程里本模块只有一份：插件运行时把对
 * `@ftai/plugin-sdk/host`、本包与 `cordis` 的引用都解析到运行时自己的那一份，插件把 `@ftai/plugin-sdk` 与 `cordis`
 * 写进 devDependencies 即可。
 * @module @ftai/plugin-host-api
 */
import { Service, type Context } from 'cordis'
import type { AgentCancelCause, AgentErrorInfo, AgentOptions, AgentSource, AgentStatus, ApprovalOutcome, AskUserQuestionAnswer, AskUserQuestionRequestEvent, CancelOptions, FsObservation, FsTarget, FsWriteIntent, InboxTarget, JsonValue, LlmCallConfig, ModelRef, PreStepDecision, PreToolDecision, RequestErrorAction, RequestFailure, StreamFrame, ToolContent, ToolExecutionMode, ToolFilter, ToolSchema, UserContent, UserMessage } from './generated.ts'
import type { AttachmentStoreService } from './attachments.ts'
import type { FileSystemService } from './fs.ts'
import type { JobRegistry } from './jobs.ts'
import type { LlmService, LlmStreamOptions, StreamChunk } from './llm.ts'
import type { CommandsService, SkillsService, UserQuestionsService, WebService } from './capabilities.ts'
import type { ApprovalRequest, ApprovalService, SandboxPolicyService, SandboxProvider, ShellExecutor } from './permissions.ts'
import type { SystemPromptService } from './prompt.ts'
import type { SessionEvent } from './session-events.ts'
import type { SessionHandle, SessionProjectionsService, SessionsService } from './sessions.ts'
import type { SubagentRuntime } from './subagents.ts'
import type { PostToolDecision, ToolCallView, ToolExecutionInput, ToolExecutionModeInput, ToolExecutionResult, ToolGuard, ToolGuardOptions, ToolPresentedResult, ToolResultView } from './tools.ts'

export * from './generated.ts'
export * from './attachments.ts'
export * from './fs.ts'
export * from './jobs.ts'
export * from './llm.ts'
export * from './platform.ts'
export * from './capabilities.ts'
export * from './credentials.ts'
export * from './permissions.ts'
export * from './prompt.ts'
export * from './session-events.ts'
export * from './sessions.ts'
export * from './session-history.ts'
export * from './presets.ts'
export * from './subagents.ts'
export * from './tools.ts'
export * from './storage.ts'
export * from './settings.ts'
export * from './subprocess.ts'
export * from './local-install.ts'
export * from './message-feeds.ts'
export * from './runtime-context.ts'
export * from './cmdline.ts'
export * from './web.ts'

/** 收件箱（0.12 的 `Inbox`）：agent 待处理的输入。形状有变：读与改都要跨进程，都是异步的。 */
export interface Inbox {
  /** 排队的消息，每条单独成一轮。 */
  readonly nextTurn: Promise<readonly UserMessage[]>
  /** 插话，下一步开始时全部认领。 */
  readonly nextStep: Promise<readonly UserMessage[]>
  /** 丢弃全部待处理的输入，先插话后排队。 */
  clear(): Promise<void>
  append(target: InboxTarget, message: UserMessage): Promise<void>
  prepend(target: InboxTarget, message: UserMessage): Promise<void>
  /** 原地换掉一条，返回它是否还在。 */
  replace(messageId: string, message: UserMessage): Promise<boolean>
  /** 撤下一条（记作丢弃），返回它是否还在。 */
  remove(messageId: string): Promise<boolean>
  /** 同数组的 splice，负的 `start` 从末尾算；删掉的记作丢弃。 */
  splice(target: InboxTarget, start: number, deleteCount: number, inserted: readonly UserMessage[]): Promise<readonly UserMessage[]>
}

/**
 * agent 的句柄。agent 与会话一一对应，同一个 id 总是同一个对象，直到会话从宿主内存卸下（`agent/disposed`）。
 * 形状有变：0.12 的同步方法与属性要跨进程，都是异步的，加 `await`。写入失败（如会话被 0.12 开着、子 agent 的会话）时 Promise 拒绝。
 */
export interface AgentHandle {
  readonly id: string
  readonly session: SessionHandle
  /** 这个 agent 的上下文：`on`、`effect`、`tools`、`systemPrompt`、`agents` 都只对它生效，随 agent 卸下或放手撤销。 */
  readonly ctx: Context
  /** 这个 agent 此刻的请求配置。 */
  readonly options: Promise<AgentOptions>
  readonly status: Promise<AgentStatus>
  readonly inbox: Inbox
  /** 把消息放进收件箱的一张清单，`wakeup` 时唤醒驱动。这一轮已经取消时插话改排队。 */
  send(message: UserMessage, target: InboxTarget, wakeup: boolean): Promise<void>
  /** 排队单独成一轮，唤醒驱动。 */
  followup(message: UserMessage): Promise<void>
  /** 插话：在跑时下一步认领，空闲时开始一轮。 */
  steer(message: UserMessage): Promise<void>
  /** 放进下一步的输入，不唤醒。 */
  inject(message: UserMessage): Promise<void>
  /** 取消在跑的这一轮或维护任务；不给 `keepInbox` 时一并丢掉待处理的输入。 */
  cancel(cause: AgentCancelCause, options?: CancelOptions): Promise<void>
  /** 等到没有驱动与维护任务在跑。 */
  whenIdle(): Promise<void>
  /** 占住空闲的 agent 做维护，期间的发送排进队列；不空闲时报错。`signal` 随 `cancel` 触发。 */
  runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T>
}

/** 同 0.12 的 `Agent`：agent 的句柄。 */
export type Agent = AgentHandle

/** 同 0.12 的 `ToolRunContext`：工具执行时拿到的调用句柄。 */
export interface ToolRunContext extends ToolExecution {
  /**
   * 给这次调用的结果带一条上下文，记下结果之后排进插话、下一步交给模型；复合工具用它把嵌套调用的上下文带回来。形状有变：`source.kind`
   * 不能是 `user`（抛错），其余的来源写进会话时统一成工具的通知，原来的 `kind` 留在摘要里；图片与文件要在附件存储里。
   */
  deferContext(context: UserMessage): void
  /** 这次调用成功时，这一批结果记下之后结束这一轮（同一条回复里的其他调用照常跑完）。失败的结果不看它。 */
  concludeTurn(): void
}

/** `tools/execute` 的监听者拿到的句柄（0.12 的 `ToolDispatchExecution`）：可以换 `signal`，只在监听者运行期间；去不掉调用方的取消。 */
export interface ToolDispatchExecution extends Omit<ToolExecution, 'signal'> {
  signal: AbortSignal
}

/** 同 0.12：会话 id、工具调用 id、消息 id 与推理档位都是字符串，不是品牌类型。 */
export type SessionId = string
export type ToolCallId = string
/** cordis 的 `FiberState`：上游是 `const enum`，`verbatimModuleSyntax` 下不能直接用，取这份。 */
export const FiberState = { PENDING: 0, LOADING: 1, ACTIVE: 2, FAILED: 3, DISPOSED: 4, UNLOADING: 5 } as const
/** 事件在会话日志里的序号（0.12 是品牌类型，这里就是数字）。 */
export type SessionSeq = number
export type OptionalSessionSeq = number | null
export type MessageId = string
export type ReasoningEffortId = string

/** 消息来源（0.12 的 `MessageSource`）：`kind` 是字符串，插件用自己的不用登记。 */
export type MessageSource = UserMessage['source']
/** 0.12 里登记消息来源的表。这里 `kind` 不查表，留着只为 0.12 的模块扩充照常编译。 */
export interface MessageSourceMap {}
/** 给模型看的上下文的形式（同 0.12）：`snapshot` 只留最新一份，`notice` 是一次性的提醒。 */
export type ContextFormed =
  | { readonly form?: never }
  | { readonly form: 'instructions' }
  | { readonly form: 'catalog' }
  | { readonly form: 'snapshot'; readonly sections: readonly { readonly name: string; readonly text: string }[] }
  | { readonly form: 'notice'; readonly summary: string }

/** 同 0.12 的 `createUserMessage`：给一条用户消息分配 id，并冻结。`source.kind` 写消息的来源，`user` 在界面上显示成用户发的。 */
export function createUserMessage(input: { readonly content: readonly UserContent[]; readonly source: UserMessage['source'] }): Readonly<UserMessage> {
  return Object.freeze({ content: [...input.content], source: input.source, role: 'user', id: crypto.randomUUID() })
}

/** 同 0.12 的 `AgentSetup`：agent 发布之前往它的上下文里注册（工具、提示词段、收起工具、监听者）。只做组合，不驱动它。 */
export type AgentSetup = (agentCtx: Context, agent: Agent) => { commit(): void } | Promise<{ commit(): void } | void> | void

/** `ctx.agents.create` 的参数（0.12 的 `CreateAgentOptions`）。 */
export interface CreateAgentOptions {
  /** 不给时生成一个。已有的会话 id 报错。 */
  readonly sessionId?: string
  /** 持有它的 agent：持有者放手或卸下时它也放手。经 `agent.ctx.agents.create` 建时默认是那个 agent。 */
  readonly parentAgent?: Agent
  /** 只收 `cwd`（绝对路径，不给时用宿主的默认目录）。插件不能写血缘。 */
  readonly meta?: {
    readonly cwd?: string
    /** 新会话的 Agent 预设（`ctx.agentPresets`），记进会话头；不给时用用户选的默认预设，没有这个预设时报 `agent-preset/not-found`。 */
    readonly agentPreset?: string
  }
  /**
   * 建在哪个工作区（界面的项目，`ctx.workspaceRegistry` 的 id）里：目录取工作区的路径，建好即挂到它下面，会话出现在侧栏的这个项目里。
   * 不能与 `meta.cwd` 同给。工作区不在时报 `workspace/not-found`，不建会话；挂接失败时会话照常建好（留在项目之外）。要在别的目录里
   * 干活（如 worktree），建好后经 `ctx.workingDirectory.set` 换目录，项目归属不变。
   */
  readonly workspaceId?: string
  /** 模型配置；不给时用新对话的默认模型。 */
  readonly agentOptions?: AgentOptions
  /**
   * 模型在这个会话（及它的子 agent 的会话）里跑的命令额外加的环境变量，如外部应用经 `ftai app` 交给插件的运行参数。放手
   * （`dispose`）或插件进程退出时撤掉；只在内存里，不记进会话日志。宿主自己设的 `FTAI_*` 以宿主的为准；插件给的不按名字过滤。
   * 名字不能为空、不能含 `=`，名字与值都不能含 NUL，否则报 `invalid_params`。
   */
  readonly env?: Readonly<Record<string, string>>
  /**
   * 列不列在用户的会话列表里（桌面端的侧栏、搜索与项目，手机上的列表），不给时列出。外部应用（`ftai app` 起的进程）给
   * `false`：会话里有应用自己的内容、只该在应用里看时用，桌面端打开这样的会话时只读，并提示到应用里查看。一方插件也能给，
   * 会话同样不列出，入口由插件自己的页面给，桌面端打开时照常能对话。第三方插件给 `false` 报 `invalid_params`。宿主把它连同
   * 应用或插件名一起记进会话，从这个会话分叉出的会话沿用。
   */
  readonly listed?: boolean
  /**
   * 新会话的标题，当作用户起的记下：之后不再自动生成，用户照样能改。外部应用与一方插件能给，第三方插件给时报
   * `invalid_params`；没有可见字符时报 `session/title-invalid`。
   */
  readonly title?: string
  /** 取消这次建立。 */
  readonly signal?: AbortSignal
  readonly setup?: AgentSetup
}

/** `ctx.agents.resume` 的参数（0.12 的 `ResumeAgentOptions`）。 */
export interface ResumeAgentOptions {
  /**
   * 已有的会话 id，不存在时报错。可以是用户正开着的会话，也可以是本插件已经持有的（每次续都多一个持有者）。续失败时这次 `setup`
   * 在 agent 上做的注册不撤销（setup 拿到的就是 `agent.ctx`），随 agent 卸下一起撤；不想留着就自己撤。
   */
  readonly resumeSessionId: string
  readonly parentAgent?: Agent
  readonly agentOptions?: AgentOptions
  /** 同 `CreateAgentOptions.env`：给了就换掉之前给的，不给时沿用还没撤掉的。 */
  readonly env?: Readonly<Record<string, string>>
  readonly signal?: AbortSignal
  readonly setup?: AgentSetup
}

/** `ctx.agents.create`、`resume` 的结果（0.12 的 `AgentHandle`）：agent 与放手它的方法。 */
export interface OwnedAgent {
  readonly agent: Agent
  /**
   * 放手：停下在跑的一轮（待处理的输入留着，取消原因记 `{ kind: 'hook', reason: 'plugin-disposed' }`），撤销 `agent.ctx` 上的注册，
   * 放手它持有的 agent；之后没人跟随时会话在下一次核对时（最长约 1 分钟）卸下。持有它的插件停用时自动调用。
   */
  dispose(): Promise<void>
}

/** 一次工具调用的句柄（0.12 的 `ToolExecution`）：同一次调用总是同一个对象，可以作 WeakMap 的键。 */
export interface ToolExecution {
  readonly token: string
  readonly callId: string
  /** 所在调用树的根调用：模型发起的调用等于 `callId`，嵌套调用是调用方传的值。 */
  readonly rootCallId: string
  readonly name: string
  /** 模型给的参数（解析后的 JSON，同 0.12；解析不了时是原文）。 */
  readonly arguments: unknown
  readonly agent: AgentHandle
  /**
   * 发起这次调用的那一步实际用的模型（代替 0.12 读的 `agent.session.requestHeader().config`），子 agent 里是它自己的；
   * 不是模型发起的调用没有。
   */
  readonly model?: ModelRef
  /** 同 0.12：这次调用被取消（如轮次取消）时触发；只在工具执行期间可能触发。 */
  readonly signal: AbortSignal
}

/** 插件记录：插件写进会话的可忽略事件。 */
export interface PluginRecord {
  readonly type: string
  readonly seq: number
  readonly time: number
  readonly data: unknown
}

// ---- 工具（同 0.12 的 `tools`：参数与结果的写法是 JSON Schema 的一个子集，类型由它推出）----

/** 各种值都可以带的说明。 */
export interface ValueSchemaAnnotations {
  description?: string
  title?: string
  default?: JsonValue
  examples?: JsonValue
}

export interface StringValueSchemaSpec extends ValueSchemaAnnotations {
  type: 'string'
  enum?: readonly string[]
  const?: string
}

export interface NumberValueSchemaSpec extends ValueSchemaAnnotations {
  type: 'number'
  enum?: readonly number[]
  const?: number
}

export interface IntegerValueSchemaSpec extends ValueSchemaAnnotations {
  type: 'integer'
  enum?: readonly number[]
  const?: number
}

export interface BooleanValueSchemaSpec extends ValueSchemaAnnotations {
  type: 'boolean'
  enum?: readonly boolean[]
  const?: boolean
}

export interface NullValueSchemaSpec extends ValueSchemaAnnotations {
  type: 'null'
  enum?: readonly null[]
  const?: null
}

export interface ArrayValueSchemaSpec extends ValueSchemaAnnotations {
  type: 'array'
  items?: ValueSchemaSpec
}

export interface ObjectValueSchemaSpec extends ValueSchemaAnnotations {
  type: 'object'
  properties?: ParameterSchemaSpec
  additionalProperties: boolean
}

/** 任意 JSON 值，发给模型时只带说明。 */
export interface JsonValueSchemaSpec extends ValueSchemaAnnotations {
  type: 'json'
}

export interface OneOfValueSchemaSpec extends ValueSchemaAnnotations {
  oneOf: readonly [ValueSchemaSpec, ValueSchemaSpec, ...ValueSchemaSpec[]]
}

export type ValueSchemaSpec = StringValueSchemaSpec | NumberValueSchemaSpec | IntegerValueSchemaSpec | BooleanValueSchemaSpec | NullValueSchemaSpec | ArrayValueSchemaSpec | ObjectValueSchemaSpec | JsonValueSchemaSpec | OneOfValueSchemaSpec

/** 一个参数：值的写法，必填的另标 `required: true`。 */
export type ParameterPropertySpec = ValueSchemaSpec & { required?: true }

/** 参数表：参数名 → 写法。 */
export type ParameterSchemaSpec = { [key: string]: ParameterPropertySpec; [key: symbol]: never }

type Simplify<T> = { [K in keyof T]: T[K] } & {}
type StringKeyOf<S> = Extract<keyof S, string>
type RequiredKeys<S> = { [K in StringKeyOf<S>]: S[K] extends { required: true } ? K : never }[StringKeyOf<S>]
type InferProperties<S, Depth extends unknown[]> = Simplify<{ [K in RequiredKeys<S>]: InferValueAt<S[K], Depth> } & { [K in Exclude<StringKeyOf<S>, RequiredKeys<S>>]?: InferValueAt<S[K], Depth> }>
type InferObject<S extends { additionalProperties: boolean }, Depth extends unknown[]> = S extends { properties: infer P }
  ? S['additionalProperties'] extends true ? InferProperties<P, Depth> & Record<string, JsonValue> : InferProperties<P, Depth>
  : S['additionalProperties'] extends true ? Record<string, JsonValue> : Record<string, never>
type InferScalar<S, Fallback> = S extends { const: infer C } ? C : S extends { enum: readonly (infer E)[] } ? E : Fallback
type Deeper<Depth extends unknown[]> = [unknown, ...Depth]
type InferValueAt<S, Depth extends unknown[]> = Depth['length'] extends 16 ? JsonValue
  : S extends { type: 'string' } ? InferScalar<S, string>
  : S extends { type: 'number' | 'integer' } ? InferScalar<S, number>
  : S extends { type: 'boolean' } ? InferScalar<S, boolean>
  : S extends { type: 'null' } ? null
  : S extends { type: 'array' } ? S extends { items: infer I } ? InferValueAt<I, Deeper<Depth>>[] : JsonValue[]
  : S extends { type: 'object'; additionalProperties: boolean } ? InferObject<S, Deeper<Depth>>
  : S extends { type: 'json' } ? JsonValue
  : S extends { oneOf: readonly unknown[] } ? InferValueAt<S['oneOf'][number], Deeper<Depth>>
  : never

/** 同 0.12 的 `tools`：值的写法对应的 TS 类型。 */
export type InferValue<S> = InferValueAt<S, []>
/** 同 0.12 的 `tools`：参数表对应的参数对象类型。 */
export type InferArgs<S> = InferProperties<S, []>

/**
 * 申请提权的两个参数（`sandboxEscalation: true` 时由宿主加进参数表，写法与说明同核心的文件工具）：为这一次调用申请更宽的
 * 沙箱模式，两个一起给。宿主在执行之前已经按它们审批并定下了这一次的模式，插件只是读得到。
 */
export interface SandboxEscalationArgs {
  sandbox_permissions?: 'workspace-write' | 'danger-full-access'
  justification?: string
}

/** 工具收到的参数：声明了 `sandboxEscalation` 时多出申请提权的两个参数。 */
export type ToolArgs<S, E extends boolean> = E extends true ? Simplify<InferArgs<S> & SandboxEscalationArgs> : InferArgs<S>

/** 同 0.12 `tools` 的 `DefineToolOptions`：参数与结果的类型由写法推出。 */
export interface DefineToolOptions<S extends ParameterSchemaSpec, O extends ValueSchemaSpec, E extends boolean = false> {
  readonly name: string
  readonly description: string
  readonly parameters: S
  readonly output: {
    readonly schema: O
    /**
     * 把执行结果变成给模型看的内容：文本块与图片块（图片先经 `ctx.attachments.saveImages` 存下，块里放它的引用）。
     * 在插件进程里、执行之后调用。
     */
    render(args: ToolArgs<S, E>, value: InferValue<NoInfer<O>>): readonly ToolContent[]
  }
  /**
   * 能不能与同一条回复里相邻的调用一起跑。函数形式每次按参数问一次（形状有变：宿主等它的答复，超时 5 秒；抛错、超时、崩溃或不是 `true`
   * 都按独占）。要快、不要有副作用。
   */
  readonly isConcurrencySafe?: boolean | ((args: ToolArgs<S, E>) => boolean | Promise<boolean>)
  /** 单个工具的超时（毫秒）：到时这次调用记作 `TOOL_TIMEOUT`，`exec.signal` 随之触发。`tools/execute` 的监听者也算在内。不给时不限时。 */
  readonly timeoutMs?: number
  /**
   * 结果写进会话之前的最后一次改写，只换给模型看的内容，拒绝、超时、取消的结果也经过这里。返回 `undefined` 不换。形状有变：可以是异步的，
   * 拿到的是快照（`exec` 没有活的 agent 以外的东西）；抛错或超时（30 秒，这一轮已取消时 2 秒）时结果换成固定的失败文本，不回退到原文。
   */
  finalizeContent?(exec: Readonly<ToolExecution>, result: Readonly<ToolExecutionResult>): readonly ToolContent[] | undefined | Promise<readonly ToolContent[] | undefined>
  /** 工具卡片按参数的待定视图。只影响显示，要快（宿主最多等 2 秒），抛错或等不到时按默认卡片。结论随会话记下，回放时不再调用。 */
  presentCall?(args: ToolArgs<S, E>): ToolCallView | undefined | Promise<ToolCallView | undefined>
  /** 工具卡片按结果的完成视图。同 `presentCall`。 */
  presentResult?(args: ToolArgs<S, E>, result: ToolPresentedResult): ToolResultView | undefined | Promise<ToolResultView | undefined>
  /** 默认要用户审批（`tools/pre-execute` 的默认结论为 ask）。 */
  readonly needsApproval?: boolean
  /**
   * 可以为一次调用申请更宽的沙箱模式，同核心的文件工具（0.12 插件自己带的 `sandbox_permissions` 与 `justification`）：
   * 宿主给参数表加上这两个参数（`parameters` 里不能自带），执行之前按申请经审批定下这一次的模式，没批准时工具不执行、
   * 模型收到说明；`ctx.fs.writeBytes` 带着这次调用（`execution: exec`）写入时按这个模式围住，越界被拒时错误的说明带被拒
   * 标记与提权提示，抛给模型即可。批准只管这一次调用。
   */
  readonly sandboxEscalation?: E
  /**
   * 始终延迟加载（同 dsh）：不进首步的工具表，模型经 `tool_search` 加载之后才拿到完整定义，省下每一步都带着它的开销。
   * 模型只能从提示词里知道有这个工具，所以要在插件自己的提示词段（`ctx.systemPrompt.section`）里列出工具名，并写明调用前先用
   * `tool_search` 加载。适合用户点明了才会用到的工具；模型要主动想到去用的工具不要延迟。
   */
  readonly deferLoading?: boolean
  execute(args: ToolArgs<S, E>, exec: ToolRunContext): Promise<InferValue<NoInfer<O>>>
}

/** 一个可以注册的工具（`defineTool` 的结果）。 */
export interface ToolDefinition {
  readonly name: string
  readonly description: string
  /** `defineTool` 的参数表，或根上 `type: 'object'` 的 JSON Schema（同 0.12 直接调 `ctx.tools.register`，schema 来自外面时用）。 */
  readonly parameters: ParameterSchemaSpec | Readonly<Record<string, unknown>>
  readonly output: {
    /** 值的写法，或 JSON Schema 子集（`required` 数组）。 */
    readonly schema: ValueSchemaSpec | Readonly<Record<string, unknown>>
    render(args: never, value: never): readonly ToolContent[]
  }
  readonly isConcurrencySafe?: boolean | ((args: never) => boolean | Promise<boolean>)
  readonly timeoutMs?: number
  finalizeContent?(exec: Readonly<ToolExecution>, result: Readonly<ToolExecutionResult>): readonly ToolContent[] | undefined | Promise<readonly ToolContent[] | undefined>
  presentCall?(args: never): ToolCallView | undefined | Promise<ToolCallView | undefined>
  presentResult?(args: never, result: ToolPresentedResult): ToolResultView | undefined | Promise<ToolResultView | undefined>
  readonly needsApproval?: boolean
  readonly sandboxEscalation?: boolean
  readonly deferLoading?: boolean
  execute(args: never, exec: ToolRunContext): Promise<unknown>
}

/**
 * 延迟加载工具（`deferLoading`）的索引，同宿主核心插件的索引段：`names` 里这个 agent 看得到的工具（不论加载与否，被收起的不列）
 * 写成「To <purpose>, load <工具名> with tool_search before calling it.」，一个都看不到时是空串。加载前后结果不变，系统提示词
 * 不随加载而变。用在插件提示词段的函数形式里：`text: ({ agent }) => deferredToolIndex(ctx.tools, agent, names, purpose)`。
 */
export async function deferredToolIndex(tools: ToolsService, agent: AgentHandle | undefined, names: readonly string[], purpose: string): Promise<string> {
  const found = await Promise.all(names.map(async name => (await tools.get(name, agent)) === undefined ? undefined : name))
  const shown = found.filter((name): name is string => name !== undefined)
  if (shown.length === 0) return ''
  const list = shown.length <= 2 ? shown.join(' or ') : `${shown.slice(0, -1).join(', ')}, or ${shown[shown.length - 1]}`
  return `To ${purpose}, load ${list} with tool_search before calling it.`
}

/** 同 0.12 `tools` 的 `defineTool`：参数与结果的类型由 `parameters` 与 `output.schema` 推出。 */
export function defineTool<const S extends ParameterSchemaSpec, const O extends ValueSchemaSpec, const E extends boolean = false>(options: DefineToolOptions<S, O, E>): ToolDefinition {
  return options as unknown as ToolDefinition
}

/** 插件记录的类型表：插件以模块扩充声明自己的记录（同 0.12 `session` 的 PluginRecordMap）。 */
export interface PluginRecordMap {}

export interface ToolsService {
  register(definition: ToolDefinition): () => void
  /** 收起工具，多个限制取交集。只能在 `agent.ctx.tools` 上调用（同 0.12）。 */
  restrict(filter: ToolFilter): () => void
  /**
   * 只能拒绝的关口，排在全部 `tools/pre-execute` 与审批之后、工具体之前。在 `agent.ctx.tools` 上调用时只管那个 agent 的调用。
   * 关口失败当它没表态，`options.failClosed` 为 true 时按拒绝。
   */
  guard(guard: ToolGuard, options?: ToolGuardOptions): () => void
  /** 形状有变：0.12 里是同步的，给完整定义。这里只有 schema，不含执行体。`scope` 给出时按它看到的，不给时按全局的。 */
  get(name: string, scope?: AgentHandle): Promise<ToolSchema | undefined>
  /** 形状有变：0.12 里是同步的。看得到的工具的 schema，按名字排好，含还没加载的延迟工具。`scope` 同 {@link get}。 */
  schemas(scope?: AgentHandle): Promise<ToolSchema[]>
  /** 形状有变：0.12 里是同步的。不认识的工具、判定失败或不是 `true` 都是 `exclusive`。 */
  executionMode(exec: ToolExecutionModeInput): Promise<ToolExecutionMode>
  /**
   * 执行一次工具调用，与模型发起的调用走同一条路：`tools/pre-execute`、审批、`guard`、沙箱、`tools/execute`、`tools/post-execute`。不写 tool/call
   * 与 tool/result，上下文与 `concludesTurn` 在结果里，由调用方带进自己的结果（`exec.deferContext`）。要审批的调用只能在进行中的一轮里。
   * 失败与取消都是失败的结果；没有这个 agent、会话已归档时 Promise 拒绝。
   */
  execute(exec: ToolExecutionInput): Promise<ToolExecutionResult>
}

export interface AgentsService {
  /** 本进程见过的 agent（同一个 id 总是同一个对象）；要全部活着的用 `list`。 */
  get(id: string): AgentHandle | undefined
  /** 形状有变：0.12 里是同步的。宿主内存里全部的 agent，按建立的先后。 */
  list(): Promise<AgentHandle[]>
  /** 形状有变：0.12 里是同步的。没有持有者的 agent。 */
  roots(): Promise<AgentHandle[]>
  /** 形状有变：0.12 里是同步的。`owner` 是这个 agent 的直接持有者。 */
  isOwnedBy(id: string, owner: Agent): Promise<boolean>
  create(options?: CreateAgentOptions): Promise<OwnedAgent>
  resume(options: ResumeAgentOptions): Promise<OwnedAgent>
  /** 这条异步链路的发起者：工具执行与带 agent 的扩展点监听者里是那个 agent。只在插件进程内有效，不是权限依据。 */
  currentInitiator(): AgentHandle | undefined
  /** 同 `currentInitiator`，没有发起者时抛错。 */
  requireInitiator(): AgentHandle
  withInitiator<T>(agent: Agent, operation: () => T): T
  withoutInitiator<T>(operation: () => T): T
}

declare module 'cordis' {
  interface Context {
    tools: ToolsService
    systemPrompt: SystemPromptService
    sessionProjections: SessionProjectionsService
    sessions: SessionsService
    agents: AgentsService
    fs: FileSystemService
    attachments: AttachmentStoreService
    llm: LlmService
    jobs: JobRegistry
    subagents: SubagentRuntime
    userQuestions: UserQuestionsService
    web: WebService
    skills: SkillsService
    commands: CommandsService
    approval: ApprovalService
    sandboxPolicy: SandboxPolicyService
    sandbox: SandboxProvider
    shell: ShellExecutor
  }

  interface Events {
    'tools/pre-execute'(exec: ToolExecution, next: () => Promise<PreToolDecision>): Promise<PreToolDecision> | PreToolDecision
    'tools/execute'(exec: ToolDispatchExecution, next: () => Promise<ToolExecutionResult>): Promise<ToolExecutionResult> | ToolExecutionResult
    'tools/post-execute'(exec: ToolExecution, result: Readonly<ToolExecutionResult>, next: () => Promise<PostToolDecision>): Promise<PostToolDecision> | PostToolDecision
    'tools/result'(exec: Readonly<ToolExecution>, result: Readonly<ToolExecutionResult>): void
    'agent/created'(payload: { agent: AgentHandle; source: AgentSource; signal: AbortSignal }): void | Promise<void>
    'agent/assistant-stream'(payload: { agent: AgentHandle; frame: StreamFrame }): void
    'session/event'(session: SessionHandle, event: SessionEvent): void
    'session/created'(session: SessionHandle): void
    'session/disposed'(session: SessionHandle): void
    'session/flush'(session: SessionHandle): void | Promise<void>
    'agent/disposed'(payload: { agent: AgentHandle }): void
    'agent/status'(payload: { agent: AgentHandle; status: AgentStatus }): void
    'agent/error'(payload: { agent: AgentHandle; turn: number; step: number; error: AgentErrorInfo }): void
    'agent/inbox/inserted'(payload: { agent: AgentHandle; message: UserMessage }): void
    'agent/inbox/claimed'(payload: { agent: AgentHandle; message: UserMessage; turn: number }): void
    'agent/inbox/discarded'(payload: { agent: AgentHandle; message: UserMessage }): void
    'agent/pre-step'(payload: { agent: AgentHandle; messages: UserMessage[]; turn: number; step: number; signal: AbortSignal }, next: () => Promise<PreStepDecision>): Promise<PreStepDecision> | PreStepDecision
    'agent/request'(payload: { agent: AgentHandle; turn: number; step: number; signal: AbortSignal }, next: () => Promise<LlmCallConfig>): Promise<LlmCallConfig> | LlmCallConfig
    'agent/request-error'(payload: { agent: AgentHandle; turn: number; step: number; provider: string; failure: RequestFailure; signal: AbortSignal }, next: () => Promise<RequestErrorAction | undefined>): Promise<RequestErrorAction | undefined> | RequestErrorAction | undefined
    'agent/turn-stopping'(payload: { agent: AgentHandle; turn: number; signal: AbortSignal }): void | Promise<void>
    /**
     * 整份写入之前：只能收紧。返回的条件与宿主的先读后改都要满足，不调用 `next` 时宿主照样跑下游；抛 `FsError` 时这次写入以它结束；
     * 其他错误、超时或插件进程不在时这次写入以 `FS_IO_ERROR` 结束。监听者总是排在观察策略之前。插件不能发起。
     */
    'fs/write-intent'(target: FsTarget, actor: ToolExecution | undefined, next: () => Promise<FsWriteIntent | undefined>): Promise<FsWriteIntent | undefined> | FsWriteIntent | undefined
    /** 编辑之前，同 `fs/write-intent`：结论是这次编辑要核对的版本。插件不能发起。 */
    'fs/edit-intent'(target: FsTarget, actor: ToolExecution | undefined, next: () => Promise<{ version: string } | undefined>): Promise<{ version: string } | undefined> | { version: string } | undefined
    /** 文件工具确定地看到了一个目标在或不在。只能监听：发起不算观察，放宽不了先读后改。 */
    'fs/observed'(target: FsTarget, observation: FsObservation, actor: ToolExecution | undefined): void
    'llm/stream'(options: LlmStreamOptions, next: () => AsyncIterable<StreamChunk>): AsyncIterable<StreamChunk> | Promise<AsyncIterable<StreamChunk>>
    /**
     * 向用户提问之前：调用 `next()` 交给后面的监听者，最后到界面的提问卡片，等用户的时间不计入这个监听者的上限（60 秒）；用户关掉提问或没有界面时
     * `next()` 以 `UserQuestionError` 拒绝。不调用 `next` 就是替用户作答。抛错、超时或插件进程不在时不算作答，交给下一个。
     */
    'user-questions/request'(request: AskUserQuestionRequestEvent & { readonly signal: AbortSignal }, next: () => Promise<AskUserQuestionAnswer>): Promise<AskUserQuestionAnswer> | AskUserQuestionAnswer
    /**
     * 工具调用要批准时：返回结论作答，或调用 `next()` 交给下一个，最里层是界面卡片。监听要声明 `approval.observe`（契约 2.3.0 起）。
     * `allowed-once` 等于用户批准这一次，包括提权；要声明 `approval.answer` 并经用户授权，否则当它没表态、交给下一个，卡上写明插件的建议。
     * 「替我审批」与审批策略 never 的会话不派发。抛错、崩溃、自身用时超过 60 秒（等 `next()` 的时间不算）、返回值不是四种之一时当它没表态、
     * 交给下一个；监听时写了 `failClosed: true` 的是 `unavailable`。
     */
    'approval/request'(request: ApprovalRequest, next: () => Promise<ApprovalOutcome>): Promise<ApprovalOutcome> | ApprovalOutcome
  }
}

const RECORD_TYPE = /^plugin:[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*)*$/

/** 这个事件类型是插件记录的写法（`plugin:` 后面是斜杠分隔的段，同 0.12）。 */
export function isPluginRecordType(type: string): boolean {
  return RECORD_TYPE.test(type)
}

/** 同 0.12 的 `session`：插件记录事件的内容；不是插件记录时为 undefined。 */
export function pluginRecordOf(event: SessionEvent): PluginRecord | undefined {
  if (!RECORD_TYPE.test(event.type) || event.ignorable !== true) return undefined
  return { type: event.type, seq: event.seq, time: event.time, data: event.data }
}

/** 插件运行时装上的宿主连接；插件进程之外调用 SDK 的写入函数时报错。 */
export interface RuntimeBridge {
  appendPluginRecord(session: SessionHandle, type: string, data: unknown): Promise<number>
  /**
   * 挂载一个 remote 命名空间，返回撤销函数。`invoke` 调用服务上对应的方法，最后一个参数是这次调用的取消信号；
   * 流式方法返回（异步）可迭代对象。`service` 是服务名，方法里经 `ctx.invocation` 读到。
   */
  mountRemote(ctx: Context, service: string, namespace: string, methods: readonly RemoteMethodEntry[], invoke: (method: string, args: unknown[], signal: AbortSignal) => unknown): () => void
}

let bridge: RuntimeBridge | undefined

/** 由插件运行时调用一次，插件不要调用。 */
export function installRuntime(runtime: RuntimeBridge): void {
  bridge = runtime
}

/**
 * 形状有变：0.12 里是同步的。追加一条插件记录（可忽略的会话事件，模型看不到），返回它的 seq；
 * 兑现时本进程的会话投影已经折叠了它（读到自己的写入）。
 */
export function appendPluginRecord<Type extends keyof PluginRecordMap & string>(session: SessionHandle, type: Type, data: PluginRecordMap[Type]): Promise<number> {
  if (!RECORD_TYPE.test(type)) return Promise.reject(new Error(`invalid plugin record type ${type}`))
  if (bridge === undefined) return Promise.reject(new Error('appendPluginRecord is only available inside the plugin process'))
  return bridge.appendPluginRecord(session, type, data)
}

// ---- 给插件前端的 remote（同 0.12 `typert-protocol` 的写法）----

/**
 * remote 失败的错误码 → `details` 的类型。插件以模块扩充登记自己的错误码，写成 `<插件 id>/<原因>`；
 * 插件前端按 `error.code` 分支时 `error.details` 带上对应的类型。
 */
export interface RemoteErrorDetailsMap {
  /** 请求不对（参数缺失或形状不对）。 */
  'remote/bad-request': { readonly issues?: readonly object[] }
  /** 调用被取消。 */
  'remote/cancelled': {}
  /** 插件后端出了没有预料到的错误；说明只给日志看。 */
  'remote/internal': {}
  /** 问一个草稿端点的模型失败（`ctx.llm.remoteDiscoverModels`）。 */
  'llm/model-discovery-rejected': { readonly settingsNs: string; readonly baseURL?: string }
}

export type RemoteErrorCode = keyof RemoteErrorDetailsMap & string

/** remote 调用的失败：插件后端在失败处抛出，宿主把错误码、说明与 `details` 原样交给插件前端。 */
export class RemoteError<Code extends RemoteErrorCode = RemoteErrorCode> extends Error {
  /** 结构上的标记：跨模块副本识别时不用 instanceof。 */
  readonly isRemoteError = true
  readonly code: Code
  readonly details: RemoteErrorDetailsMap[Code]

  constructor(code: Code, message: string, details: RemoteErrorDetailsMap[Code], options?: ErrorOptions) {
    super(message, options)
    this.name = 'RemoteError'
    this.code = code
    this.details = details
  }
}

/** `@Remote` 的选项（同 0.12 之后 dsh 的 `@Remote({ name, mode })`；dsh 的 `resources` 不支持）。 */
export interface RemoteMethodOptions {
  /** 界面调用的名字，不给时是方法名（同 `@Remote('名字')`）。 */
  readonly name?: string
  /** 流式方法：逐条给出结果。 */
  readonly mode?: 'stream'
}

/** 一个 remote 方法：服务上的方法名、界面调用的名字与是否流式。 */
export interface RemoteMethodEntry {
  readonly member: string
  readonly name: string
  readonly stream: boolean
}

/** 方法上 `@Remote` 的标记（按方法函数本身记，与类、实例无关）。 */
const MARKS = new WeakMap<Function, { readonly name: string | undefined; readonly stream: boolean }>()

type MethodDecorator = <This extends object, Args extends unknown[], Result>(method: (this: This, ...args: Args) => Result, context: ClassMethodDecoratorContext<This, (this: This, ...args: Args) => Result>) => void

/**
 * 同 0.12 的 `typert-protocol`：把一个公开的实例方法标为插件前端可调用。`@Remote` 是请求/应答，`@Remote('名字')` 换一个
 * 调用名，`@Remote({ mode: 'stream' })` 是流式方法（返回可迭代对象，逐条交给界面），两者可以合写成 `@Remote({ name, mode })`。
 * 参数与返回值只能是 JSON；宿主在调用时另传最后一个参数 `signal: AbortSignal`，界面取消时触发。
 * 选项里有别的键（如 dsh 的 `resources`）时抛错：静默忽略会让方法以意料之外的名字或方式挂上。
 */
export function Remote<This extends object, Args extends unknown[], Result>(method: (this: This, ...args: Args) => Result, context: ClassMethodDecoratorContext<This, (this: This, ...args: Args) => Result>): void
export function Remote(option: string | RemoteMethodOptions): MethodDecorator
export function Remote(first: unknown, _context?: ClassMethodDecoratorContext): void | MethodDecorator {
  if (typeof first === 'function') {
    MARKS.set(first, { name: undefined, stream: false })
    return
  }
  const option = first as string | RemoteMethodOptions
  if (typeof option !== 'string') checkRemoteOptions(option)
  return (method) => {
    MARKS.set(method, { name: typeof option === 'string' ? option : option.name, stream: typeof option === 'object' && option.mode === 'stream' })
  }
}

function checkRemoteOptions(option: unknown): void {
  if (typeof option !== 'object' || option === null) throw new TypeError('@Remote expects a call name or { name?, mode? }')
  const { name, mode, ...rest } = option as Record<string, unknown>
  const unsupported = Object.keys(rest)
  if (unsupported.length > 0) throw new TypeError(`@Remote does not support option(s) ${unsupported.join(', ')}`)
  if (name !== undefined && typeof name !== 'string') throw new TypeError('@Remote option name must be a string')
  if (mode !== undefined && mode !== 'stream') throw new TypeError("@Remote option mode must be 'stream'")
}

/** 服务上标了 `@Remote` 的方法，按原型链从子类往上找，子类的同名方法优先。 */
function remoteMethodsOf(service: object): RemoteMethodEntry[] {
  const methods = new Map<string, RemoteMethodEntry>()
  for (let proto = Object.getPrototypeOf(service) as object | null; proto !== null && proto !== Service.prototype; proto = Object.getPrototypeOf(proto) as object | null) {
    for (const member of Object.getOwnPropertyNames(proto)) {
      const value = Object.getOwnPropertyDescriptor(proto, member)?.value as unknown
      const mark = typeof value === 'function' ? MARKS.get(value) : undefined
      const name = mark?.name ?? member
      if (mark !== undefined && !methods.has(name)) methods.set(name, { member, name, stream: mark.stream })
    }
  }
  return [...methods.values()]
}

/**
 * 同 0.12 的 `typert-protocol`：给插件前端提供 remote 服务的服务基类。服务名就是 remote 命名空间（可另给 `namespace`），
 * 由插件 id 派生，所有插件里唯一；服务在时命名空间挂着，服务撤销（插件停用、卸载）时随之撤销。
 * 插件进程之外（如插件自己的单测）不挂载，服务照常可用。
 */
export abstract class TypertRemoteService<T = never> extends Service<T> {
  protected constructor(ctx: Context, serviceKey: string, options?: { readonly namespace?: string }) {
    super(ctx, serviceKey)
    const namespace = options?.namespace ?? serviceKey
    const methods = remoteMethodsOf(this)
    const invoke = (name: string, args: unknown[], signal: AbortSignal): unknown => {
      const entry = methods.find((method) => method.name === name)
      if (entry === undefined) throw new RemoteError('remote/bad-request', `unknown remote method ${name}`, {})
      return (this as unknown as Record<string, (...args: unknown[]) => unknown>)[entry.member]!(...args, signal)
    }
    ctx.effect(() => bridge?.mountRemote(ctx, serviceKey, namespace, methods, invoke) ?? (() => {}), `remote ${namespace}`)
  }
}


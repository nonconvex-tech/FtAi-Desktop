/**
 * 平台服务（0.12 的 `ctx.userQuestions`、`ctx.web`、`ctx.skills`、`ctx.commands`）：名字与参数照 0.12，载荷由扩展点表生成。
 *
 * 与 0.12 不同的地方：
 * - 跨进程，读取都是异步的；0.12 收 agent 句柄的参数这里收会话 id；
 * - 校验错误（名字、说明的写法）当场抛，重名由宿主判定：激活期间被拒时插件加载失败，之后的注册从 `handle.ready` 报；
 * - 不开放提供方（`ctx.skills.registerProvider`、`ctx.web.register*Provider`）。
 * @module
 */
import type { AskUserQuestionAnswer, AskUserQuestionRequestEvent, CommandDescriptor, CommandExecution, CommandInputDescriptor, CommandResult, SkillCatalogSnapshot, SkillDefinition, SkillRegistration, SkillSummary, WebFetchRequest, WebFetchResult, WebSearchRequest, WebSearchResult } from './generated.ts'
import type { AgentHandle } from './index.ts'

/** 一项注册的撤销函数：`ready` 在宿主收下时兑现，重名等被拒时拒绝。 */
export interface HostRegistrationHandle {
  (): void
  readonly ready: Promise<void>
}

// ---- 向用户提问 ----

/** 提问的失败（同 0.12）：`EMPTY_QUESTIONS`、`BAD_INTENT`、`BAD_ANSWER`、`CALLER_NOT_LIVE`、`DELEGATED_CALLER`、`ASK_CANCELLED`、`ASK_ABORTED`、`NO_PROVIDER`。 */
export class UserQuestionError extends Error {
  constructor(message: string, readonly code: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'UserQuestionError'
  }
}

export interface AskUserQuestionRequest extends AskUserQuestionRequestEvent {
  /** 中止时提问撤回，`ask` 以 `ASK_ABORTED` 拒绝。 */
  readonly signal?: AbortSignal
}

export interface UserQuestionsService {
  /**
   * 向用户提问：先过 `user-questions/request`，最后到界面的提问卡片。不在进行中的一轮里也可以问。
   * `wait.callId` 不给时宿主生成一个，监听者据此经 `answer` 回答。不带 `sessionId` 时没有卡片，没有插件作答就是 `NO_PROVIDER`。
   */
  ask(request: AskUserQuestionRequest): Promise<AskUserQuestionAnswer>
  /** 回答一个正在等待的提问，界面的卡片撤回。这个提问不在等了时为 false；没有逐个回答每个问题时抛 `BAD_ANSWER`。 */
  answer(sessionId: string, callId: string, answer: AskUserQuestionAnswer): Promise<boolean>
}

// ---- 联网 ----

/** 联网的失败（同 0.12）：错误码是开放的字符串，以 `WEB_` 开头，如 `WEB_PROVIDER_CREDENTIAL_MISSING`、`WEB_FETCH_TIMEOUT`。 */
export class WebError extends Error {
  constructor(message: string, readonly code: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'WebError'
  }
}

export interface WebService {
  /** 用当前登录的 FtAi 账号搜一次（消耗用户的额度，与 `web_search` 工具相同）。没有登录时抛 `WEB_PROVIDER_CREDENTIAL_MISSING`。 */
  search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult>
  /** 抓一个地址，地址校验与上限同 `web_fetch` 工具，只是不排版。非 2xx 也是结果，不抛错。 */
  fetch(request: WebFetchRequest, signal?: AbortSignal): Promise<WebFetchResult>
}

// ---- Skill ----

export interface SkillLookupOptions {
  /** 工作目录，项目里的 Skill 按它找；不给时没有项目里的。 */
  readonly cwd?: string | undefined
  readonly signal?: AbortSignal | undefined
}

export interface SkillsService {
  /** 生效的 Skill（开着、没被同名的盖住），按名字排好，与模型看到的同一份，不按调用策略过滤。 */
  list(options?: SkillLookupOptions): Promise<SkillSummary[]>
  /** 同 `list`，`complete` 说明这次是不是全部读到了。 */
  snapshot(options?: SkillLookupOptions): Promise<SkillCatalogSnapshot>
  /** 加载生效的那个同名 Skill；没有时为 undefined。 */
  get(name: string, options?: SkillLookupOptions): Promise<SkillDefinition | undefined>
  /**
   * 注册一个 Skill：进模型的 Skill 目录与用户的开关，优先级在项目的之后、用户的之前，随这项注册撤销。
   * 形状有变：只能全局注册，在 `agent.ctx` 上调用抛错；插件之间重名是错误（0.12 是后注册的被忽略）。
   */
  register(skill: SkillRegistration): HostRegistrationHandle
}

// ---- 命令 ----

/** 处理函数收到的一次调用（同 0.12）。 */
export interface CommandInvocation {
  /** 这次调用记在 `command/run`、`command/done` 上的编号。 */
  readonly commandId: string
  /** 收到命令的 agent。 */
  readonly agent: AgentHandle
  /** 命令名后面的原文，含分隔的空白。 */
  readonly rawInput: string
  /** 总是空的：命令不收附件。 */
  readonly attachments: readonly []
  /** 调用方不再等时触发。 */
  readonly signal: AbortSignal
}

/** 一条命令（0.12 的 `CommandDefinition`）。形状有变：`input` 没有 `attachments`，写了当场抛错。 */
/** 就是字符串：0.12 的品牌类型。 */
export type CommandDefinitionId = string

export interface CommandDefinition {
  readonly definitionId?: string
  /** 小写的命令名，不带斜杠：`/^[a-z][a-z0-9_-]*$/`。 */
  readonly name: string
  readonly description: string
  readonly input?: CommandInputDescriptor
  /** `command/run` 记不记用户的输入，默认记。 */
  readonly recordInput?: boolean
  handler(invocation: CommandInvocation): CommandResult | Promise<CommandResult>
}

export interface CommandsService {
  /** 注册一条命令，随这项注册撤销。在 `agent.ctx` 上调用时只对这个 agent 生效，盖住同名的全局命令。同一层里重名是错误。 */
  register(definition: CommandDefinition): HostRegistrationHandle
  /** 形状有变：0.12 收 agent，同步。这个会话看得到的命令，按名字排好。 */
  list(sessionId: string): Promise<CommandDescriptor[]>
  /** 形状有变：0.12 收 agent，同步，给完整定义。这里只有描述，处理函数过不了进程。 */
  find(sessionId: string, name: string): Promise<CommandDescriptor | undefined>
  /** 形状有变：0.12 收 agent 与附件。解析一行斜杠命令并执行，不交给模型；不是命令或没有这条命令时为 undefined。处理函数抛错时拒绝（`COMMAND_FAILED`）。 */
  execute(sessionId: string, line: string, signal?: AbortSignal): Promise<CommandExecution | undefined>
}

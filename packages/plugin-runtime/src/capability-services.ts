/**
 * SDK 以 0.12 写法另包一层的平台服务（`ctx.userQuestions`、`ctx.web`、`ctx.skills`、`ctx.commands`，接口在 `@ftai/plugin-host-api`）在插件
 * 进程里的实现。约定同 host-services.ts：`signal` 接到调用上，错误码翻成 0.12 同名的错误类，宿主协议自己的失败原样抛出。
 * @module
 */
import { Service, type Context } from 'cordis'
import {
  UserQuestionError, WebError,
  type AgentHandle, type AskUserQuestionAnswer, type AskUserQuestionDecision, type AskUserQuestionRequest, type CommandDefinition,
  type CommandDescriptor, type CommandExecution, type CommandInvocation, type CommandRun, type CommandRegistration,
  type CommandResult, type CommandsService, type HostRegistrationHandle, type SkillCatalogSnapshot, type SkillDefinition,
  type SkillLookupOptions, type SkillRegistration, type SkillsService, type SkillSummary, type UserQuestionsService, type WebFetchRequest,
  type WebFetchResult, type WebSearchRequest, type WebSearchResult, type WebService,
} from '@ftai/plugin-host-api'
import { messageOf, read, settle, type ServiceClass } from './host-services.js'
import type { HostPort, RegisteredOnHost } from './services.js'

/** 宿主收下这项注册的结果，翻成调用方拿到的句柄；没人等它时不算没接住的拒绝（运行时已经记了日志）。 */
export function handleOf(dispose: () => unknown, registration: RegisteredOnHost): HostRegistrationHandle {
  const ready = registration.ready ?? Promise.resolve()
  ready.catch(() => {})
  return Object.assign(() => { void dispose() }, { ready })
}

// ---- 向用户提问 ----

const questionError = (code: string, error: unknown): Error | undefined =>
  /^[A-Z][A-Z0-9_]*$/.test(code) ? new UserQuestionError(messageOf(error), code, { cause: error }) : undefined

const abortedQuestion = (): UserQuestionError => new UserQuestionError('ask_user_question was aborted before the user answered', 'ASK_ABORTED')

/** `user-questions/request` 的结论翻成 `next()` 的结果（同 0.12：关掉与没有人应答是拒绝）。 */
export function answerOf(decision: AskUserQuestionDecision): AskUserQuestionAnswer {
  switch (decision.kind) {
    case 'answered': return { answers: decision.answers }
    case 'dismissed': throw new UserQuestionError('The user dismissed the question.', 'ASK_CANCELLED')
    case 'unavailable': throw new UserQuestionError('no user-questions answerer accepted the request', 'NO_PROVIDER')
  }
}

export function userQuestionsService(host: HostPort): ServiceClass {
  return class UserQuestions extends Service implements UserQuestionsService {
    constructor(ctx: Context) {
      super(ctx, 'userQuestions')
    }

    /** 这个流给出一条回答就结束；丢掉它（中止、插件进程退出）时宿主撤回提问，卡片不会留给已经没人等的提问。 */
    async ask({ signal, ...request }: AskUserQuestionRequest): Promise<AskUserQuestionAnswer> {
      const stop = new AbortController()
      const aborted = (): boolean => signal?.aborted === true || stop.signal.aborted
      if (aborted()) throw abortedQuestion()
      const forward = (): void => { stop.abort(signal?.reason) }
      signal?.addEventListener('abort', forward, { once: true })
      // 挂在调用方的作用域上：插件停用时撤回卡片，答案已经没人收
      const release = this.ctx.effect(() => () => { stop.abort() }, 'userQuestions.ask')
      const frames = host.stream('userQuestions', 'ask', [request], host.pluginOf(this.ctx), stop.signal)[Symbol.asyncIterator]() as AsyncIterator<AskUserQuestionAnswer>
      try {
        const { value, done } = await settle<IteratorResult<AskUserQuestionAnswer>>(frames.next(), questionError)
        if (done === true) throw new UserQuestionError('no user-questions answerer accepted the request', 'NO_PROVIDER')
        return value
      } catch (error) {
        if (aborted()) throw abortedQuestion()
        throw error
      } finally {
        signal?.removeEventListener('abort', forward)
        void release()
        await frames.return?.()
      }
    }

    async answer(sessionId: string, callId: string, answer: AskUserQuestionAnswer): Promise<boolean> {
      return await settle(host.call('userQuestions', 'answer', [sessionId, callId, answer], host.pluginOf(this.ctx)), questionError)
    }
  }
}

// ---- 联网 ----

const webError = (code: string, error: unknown): Error | undefined =>
  code.startsWith('WEB_') ? new WebError(messageOf(error), code, { cause: error }) : undefined

/** 搜索与抓取在宿主上是两个核心插件（`webSearch`、`web`），插件看到的是一个 `ctx.web`。 */
export function webService(host: HostPort): ServiceClass {
  return class Web extends Service implements WebService {
    constructor(ctx: Context) {
      super(ctx, 'web')
    }

    async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
      return await read(signal, (cancel) => host.call('webSearch', 'search', [request], host.pluginOf(this.ctx), cancel), webError)
    }

    async fetch(request: WebFetchRequest, signal?: AbortSignal): Promise<WebFetchResult> {
      return await read(signal, (cancel) => host.call('web', 'fetch', [request], host.pluginOf(this.ctx), cancel), webError)
    }
  }
}

// ---- Skill ----

/** 这个上下文所属的 agent（`agent.ctx`）的 id；插件自己的上下文没有。 */
export type AgentOf = (ctx: Context) => string | undefined

const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/** 同 0.12 的 `validateRuntimeSkill`：写错了当场抛。 */
function validateSkill(skill: SkillRegistration): void {
  if (!SKILL_NAME.test(skill.name)) throw new Error(`invalid skill name "${skill.name}"`)
  if (skill.description.length === 0) throw new Error(`skill "${skill.name}" requires a description`)
  const { invocation } = skill
  if (invocation !== undefined && (typeof invocation.modelInvocable !== 'boolean' || typeof invocation.userInvocable !== 'boolean')) {
    throw new TypeError(`runtime skill "${skill.name}" with a non-boolean invocation policy`)
  }
}

export function skillsService(host: HostPort, agentOf: AgentOf): ServiceClass {
  return class Skills extends Service implements SkillsService {
    constructor(ctx: Context) {
      super(ctx, 'skills')
    }

    async list({ cwd, signal }: SkillLookupOptions = {}): Promise<SkillSummary[]> {
      return await read(signal, (cancel) => host.call('skills', 'list', [cwd ?? null], host.pluginOf(this.ctx), cancel), () => undefined)
    }

    async snapshot({ cwd, signal }: SkillLookupOptions = {}): Promise<SkillCatalogSnapshot> {
      return await read(signal, (cancel) => host.call('skills', 'snapshot', [cwd ?? null], host.pluginOf(this.ctx), cancel), () => undefined)
    }

    async get(name: string, { cwd, signal }: SkillLookupOptions = {}): Promise<SkillDefinition | undefined> {
      const skill = await read<SkillDefinition | null>(signal, (cancel) => host.call('skills', 'get', [name, cwd ?? null], host.pluginOf(this.ctx), cancel), () => undefined)
      return skill ?? undefined
    }

    register(skill: SkillRegistration): HostRegistrationHandle {
      if (agentOf(this.ctx) !== undefined) throw new Error('ctx.skills.register is global: call it on the plugin context, not on agent.ctx')
      validateSkill(skill)
      const plugin = host.pluginOf(this.ctx)
      let registration!: RegisteredOnHost
      const dispose = this.ctx.effect(() => {
        registration = host.register('skills', 'register', [skill], plugin, undefined, host.presetOf?.(this.ctx))
        return registration
      }, `skills.register(${skill.name})`)
      return handleOf(dispose, registration)
    }
  }
}

// ---- 命令 ----

const COMMAND_NAME = /^[a-z][a-z0-9_-]*$/

/** 同 0.12 的 `normalizeDefinition`：写错了当场抛，只把能过进程的部分交给宿主。 */
function commandRegistration(definition: CommandDefinition): CommandRegistration {
  const { name, description, input, definitionId, recordInput } = definition
  if (!COMMAND_NAME.test(name)) throw new TypeError(`command name "${name}" must match ${String(COMMAND_NAME)}`)
  if (typeof description !== 'string' || description.trim().length === 0) throw new TypeError(`command "${name}" description must not be empty`)
  if (typeof definition.handler !== 'function') throw new TypeError(`command "${name}" handler must be a function`)
  if (input !== undefined) {
    if (typeof input.hint !== 'string' || input.hint.trim().length === 0) throw new TypeError(`command "${name}" input hint must not be empty`)
    // 0.12 只拒 `attachments: true`；显式写 false 等于没写
    if ((input as { attachments?: unknown }).attachments === true) throw new TypeError(`command "${name}": commands do not take attachments`)
  }
  return {
    name,
    description,
    ...definitionId === undefined ? {} : { definitionId },
    ...input === undefined ? {} : { input: { hint: input.hint } },
    ...recordInput === undefined ? {} : { recordInput },
  }
}

/** 同 0.12 的 `normalizeResult`：处理函数给的结果在交给宿主之前核对。 */
function commandResult(name: string, value: unknown): CommandResult {
  const result = value as { kind?: unknown; text?: unknown; sourceEventSeq?: unknown } | null | undefined
  if (result?.kind === 'success') {
    if (result.text !== undefined && typeof result.text !== 'string') throw new TypeError(`command "${name}" success text must be a string when supplied`)
    const seq = result.sourceEventSeq
    if (seq !== undefined && (!Number.isSafeInteger(seq) || (seq as number) < 0)) throw new TypeError(`command "${name}" success sourceEventSeq must be a non-negative safe integer when supplied`)
    return { kind: 'success', ...result.text === undefined ? {} : { text: result.text }, ...seq === undefined ? {} : { sourceEventSeq: seq as number } }
  }
  if (result?.kind === 'error') {
    if (typeof result.text !== 'string' || result.text.trim().length === 0) throw new TypeError(`command "${name}" error text must be a non-empty string`)
    return { kind: 'error', text: result.text }
  }
  throw new TypeError(`command "${name}" handler must return a CommandResult`)
}

export interface CommandAgents {
  agentOf: AgentOf
  /** 按会话 id 取 agent 的句柄。 */
  handle(sessionId: string): AgentHandle
  /** 在这个 agent 作为发起者的上下文里运行。 */
  runAs<T>(agent: AgentHandle, operation: () => T): T
}

export function commandsService(host: HostPort, agents: CommandAgents): ServiceClass {
  return class Commands extends Service implements CommandsService {
    constructor(ctx: Context) {
      super(ctx, 'commands')
    }

    register(definition: CommandDefinition): HostRegistrationHandle {
      const wire = commandRegistration(definition)
      const plugin = host.pluginOf(this.ctx)
      const scope = agents.agentOf(this.ctx) ?? null
      const run = async (input: unknown, signal: AbortSignal): Promise<CommandResult> => {
        const { commandId, sessionId, rawInput } = input as CommandRun
        const agent = agents.handle(sessionId)
        const invocation: CommandInvocation = Object.freeze({ commandId, agent, rawInput, attachments: [] as const, signal })
        return commandResult(definition.name, await agents.runAs(agent, () => definition.handler(invocation)))
      }
      let registration!: RegisteredOnHost
      const dispose = this.ctx.effect(() => {
        registration = host.register('commands', 'register', [scope, wire], plugin, run, host.presetOf?.(this.ctx))
        return registration
      }, `commands.register(${definition.name})`)
      return handleOf(dispose, registration)
    }

    async list(sessionId: string): Promise<CommandDescriptor[]> {
      return await host.call('commands', 'list', [sessionId], host.pluginOf(this.ctx)) as CommandDescriptor[]
    }

    async find(sessionId: string, name: string): Promise<CommandDescriptor | undefined> {
      return (await host.call('commands', 'find', [sessionId, name], host.pluginOf(this.ctx)) as CommandDescriptor | null) ?? undefined
    }

    async execute(sessionId: string, line: string, signal?: AbortSignal): Promise<CommandExecution | undefined> {
      const execution = await read<CommandExecution | null>(signal, (cancel) => host.call('commands', 'execute', [sessionId, line], host.pluginOf(this.ctx), cancel), () => undefined)
      return execution ?? undefined
    }
  }
}

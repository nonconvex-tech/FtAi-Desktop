/**
 * TS 插件进程的入口（docs/architecture.md「TS 插件进程」）：由 Rust 宿主用应用自带的 Electron 以 Node 方式拉起，
 * stdin/stdout 是插件协议（connection.ts），插件的日志改走 stderr。
 *
 * 进程里用上游的 cordis 管理插件的作用域、effect 与服务，插件照 0.12 的写法写（`@ftai/plugin-sdk/host`，实现在
 * `@ftai/plugin-host-api`）。插件对 cordis 与插件接口的引用一律解析到本进程的那一份（见下面的解析钩子）。跨进程的部分：
 *
 * - 插件监听宿主的扩展点（`ctx.on('tools/pre-execute', …)` 等）：经 cordis 的 `internal/listener` 接管注册，转给宿主，
 *   宿主调用时再回到这里的监听者；瀑布的 `next()` 是回到宿主的嵌套请求。
 * - 宿主服务（扩展点表生成的 `HOST_SERVICES` 与内部的 `INTERNAL_HOST_SERVICES`）：宿主报告一个服务可用时（`service.state`）在这里提供同名服务，
 *   不可用时撤销，依赖它的插件随之停用、恢复。SDK 另包一层的服务（工具、提示词段、会话）用下面按 0.12 写法写的类，
 *   其余按元数据自动建代理（services.ts）。调用一律是 `service.call`；注册经 `this.ctx.effect` 挂在调用者的作用域上
 *   （服务按调用方追踪，同 0.12），撤销时通知宿主；注册留下的回调（如工具的执行）由宿主经 `callback` 调用；流式方法的
 *   逐条结果经 `service.item` 回来，插件不再要时发 `service.cancel`（streams.ts）。
 * - 会话投影：reducer 在这里运行；第一次用到一个会话时整批回放它的事件，之后跟随 `session/event`（projections.ts）。
 *
 * 只发给读得到的插件的凭据事件（`credentials/*-updated`）同 `domain/changed`，按插件记下监听者，每个在听的插件订阅一条宿主只给它的流
 * （credentials.ts）。
 *
 * 只在这个进程里的服务（不经宿主）：`ctx.storageDomain`、`ctx.storage`（storage.ts）、`ctx.settings`（settings.ts）、`ctx.subprocess`
 * （subprocess.ts）、`ctx.invocation`，以及插件的 HTTP `ctx.webServer`（web-server.ts）与 `ctx.connection` 的宿主一半
 * （web-connection.ts）；宿主经 `activate` 给每个插件一个数据目录。宿主结束进程之前发 `exit`，这里通知插件、撤销各插件。
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { Console } from 'node:console'
import { existsSync, readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { dirname, join } from 'node:path'
import { inspect } from 'node:util'
import { Readable } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { Context, Service, type Fiber } from 'cordis'
import {
  HOST_POINTS,
  HOST_SERVICES,
  installRuntime,
  type AgentCreated,
  type AgentDisposed,
  type AgentFailure,
  type AgentHandle,
  type AgentInboxChange,
  type AgentInboxClaimed,
  type AgentRef,
  type AgentRequest,
  type AgentRequestError,
  type AgentStatusChange,
  type AskUserQuestionAnswer,
  type AskUserQuestionDecision,
  type AskUserQuestionRequestEvent,
  type ApprovalRequestEvent,
  type AssembleContext,
  type AssistantStream,
  type FsIntent,
  type FsObserved,
  type HostPoints,
  type HostServices,
  type JsonValue,
  type PreStep,
  type PromptAssembly,
  type RemoteCallInvocation,
  type RemoteInvocation,
  type RemoteMethodEntry,
  type SessionEvent,
  type SessionEventNotice,
  type SessionHandle,
  type SessionHeader,
  type SystemPromptAssemble,
  type ToolExecution,
  type TurnStopping,
} from '@ftai/plugin-host-api'
import type { ToolExecution as WireExecution, ToolSettled } from '@ftai/plugin-host-api/generated'
import { portingOf } from '@ftai/plugin-host-api/porting'
import { INTERNAL_HOST_POINTS, INTERNAL_HOST_SERVICES, type InternalHostPoints, type InternalHostServices } from '@ftai/plugin-sdk-internal/host'
import { AgentRuntime, agentsService } from './agents.js'
import { AppReadiness, takeAppEntry } from './app-entry.js'
import { Connection, ProtocolError } from './connection.js'
import { fsIntentListener, isFsIntentPoint } from './files.js'
import { attachmentsService, fileSystemService, knownTarget, llmService } from './host-services.js'
import { compactionService, goalsService, scheduleService, workspaceRegistryService } from './platform-services.js'
import { answerOf, commandsService, skillsService, userQuestionsService, webService } from './capability-services.js'
import { presetOf } from './preset-scope.js'
import { messageFeedsService } from './message-feeds.js'
import { agentPresetsService } from './presets.js'
import { sessionPersistenceService } from './session-history.js'
import { sessionProjectionCacheService } from './session-projection-cache.js'
import { CREDENTIAL_EVENTS, CredentialUpdates, credentialsService } from './credentials.js'
import { jobsService } from './jobs.js'
import { localInstallService, takeHostGivenEnv } from './local-install.js'
import { downstream, freezeDeep, Iterations } from './llm-stream.js'
import { OWN_EVENTS, PluginEvents } from './plugin-events.js'
import { approvalService, sandboxPolicyService, sandboxService, shellService } from './permission-services.js'
import { ProjectionRuntime, sessionProjectionsService } from './projections.js'
import { systemPromptService } from './prompt.js'
import { createSessionHandle, sessionsService, type SessionPort } from './sessions.js'
import { proxyService, type HostPort, type RegisteredOnHost } from './services.js'
import { PluginSettings, type SettingsPlan } from './settings.js'
import { storageServices } from './storage.js'
import { HostStreams } from './streams.js'
import { subagentsService } from './subagents.js'
import { SubprocessRuntime } from './subprocess.js'
import { ToolRuntime } from './tools.js'
import { WebConnection } from './web-connection.js'
import { WebRuntime } from './web-server.js'

/**
 * 插件与运行时必须共用一份的模块：cordis（第二份会让作用域与服务分裂）与插件接口（运行时装上的宿主连接在这一份里）。
 * 插件不论从哪里引用、自己的 node_modules 里有没有，都解析到运行时自己的那一份；`@ftai/plugin-sdk/host` 是插件写的入口，
 * 运行时不带 SDK，直接解析到它背后的 `@ftai/plugin-host-api`。
 */
const SHARED_MODULES = new Map([
  ['cordis', 'cordis'],
  ['@ftai/plugin-host-api', '@ftai/plugin-host-api'],
  ['@ftai/plugin-sdk/host', '@ftai/plugin-host-api'],
  ['@ftai/plugin-sdk-internal/host', '@ftai/plugin-sdk-internal/host'],
])
/**
 * 插件自己装不到时由运行时补上的模块：0.12 的宿主自带这些包，插件常常只把它写在 `devDependencies` 里，从 npm 安装时装不上。
 * 不同于 {@link SHARED_MODULES}，插件自己装了（`dependencies`，或经 `peerDependencies` 自动装上）就用它自己的版本，
 * 多一份不影响别的插件：配置的 schema 经 standard schema 的 `~standard` 校验，不认实例。
 */
const FALLBACK_MODULES = new Set(['@deepseek-ai/schemastery'])
registerHooks({
  resolve(specifier, context, nextResolve) {
    const shared = SHARED_MODULES.get(specifier)
    if (shared !== undefined) return nextResolve(shared, { ...context, parentURL: import.meta.url })
    if (!FALLBACK_MODULES.has(specifier)) return nextResolve(specifier, context)
    try {
      return nextResolve(specifier, context)
    } catch (error) {
      // import 报 ERR_MODULE_NOT_FOUND，require 报 MODULE_NOT_FOUND
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ERR_MODULE_NOT_FOUND' && code !== 'MODULE_NOT_FOUND') throw error
      return nextResolve(specifier, { ...context, parentURL: import.meta.url })
    }
  },
})

/** 扩展点与服务的元数据：公开部分与内部部分合在一起（宿主另按插件名核对内部服务的调用方）。 */
const POINTS = { ...HOST_POINTS, ...INTERNAL_HOST_POINTS }
const SERVICES = { ...HOST_SERVICES, ...INTERNAL_HOST_SERVICES }
type Points = HostPoints & InternalHostPoints
type Services = HostServices & InternalHostServices

// stdin 与 stdout 只给协议用。全部插件共用这个进程，一个插件读 `process.stdin` 或写 `process.stdout`（0.12 的入口常这么写）
// 就会拆散协议、连累别的插件：协议留着原来的流，插件看到的 stdin 是空的，stdout 走 stderr。外部应用的入口接了 stdio 时
// （`FTAI_APP_STDIN`、`FTAI_APP_STDOUT`，见 app-entry.ts）stdin、stdout 是那两条连接。console 的方法一律走 stderr，日志不混进应用的协议
const protocolInput = process.stdin
const protocolOutput = process.stdout
const appEntry = takeAppEntry(process.env)
// 宿主只给这个进程设的 `FTAI_CLI`、`FTAI_WEB_PORT` 也摘掉，剩下的 `FTAI_*` 是后台服务的启动环境（`ctx.localInstall.cli.env`，见 local-install.ts）
const hostGiven = takeHostGivenEnv(process.env)
Object.defineProperty(process, 'stdin', { configurable: true, value: appEntry.stdin ?? Readable.from([]) })
Object.defineProperty(process, 'stdout', { configurable: true, value: appEntry.stdout ?? process.stderr })
globalThis.console = new Console(process.stderr, process.stderr)
// 插件没接住的拒绝（如没 await 的 `agent.followup()`）与回调里同步抛出、没人接住的异常（计时器、事件回调）只算它自己的错：
// 记进日志，不带倒同一进程里的其他插件，也不让它们的注册随进程重启一起撤销（Q4）
process.on('unhandledRejection', (reason) => { console.error('[plugin-runtime] unhandled rejection:', reason) })
process.on('uncaughtException', (error) => { console.error('[plugin-runtime] uncaught exception:', error) })
// 宿主不在了时写协议会 EPIPE：收尾时还有注册要撤销，不能让它变成未捕获的异常打断收尾
protocolOutput.on('error', () => {})

const connection = new Connection(protocolInput, protocolOutput)
let nextRegistration = 1

function fail(error: unknown): void {
  console.error('[plugin-runtime] host rejected a registration:', error)
}

/** 一项注册的撤销函数：通知宿主撤销，只生效一次。 */
function disposer(id: number, onDispose: () => void): () => void {
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    onDispose()
    connection.notify('unregister', { id })
  }
}

// ---- 宿主服务 ----

type ServiceName = keyof Services
type MethodName<S extends ServiceName> = keyof Services[S] & string
type Spec<S extends ServiceName, M extends MethodName<S>> = Services[S][M] extends { args: infer Args; output: infer Output } ? { args: Args; output: Output } : never

/** 宿主经回调发来的一次调用：取消信号，以及流式调用逐条送回结果的出口。 */
interface CallContext {
  readonly signal: AbortSignal
  emit(item: unknown): void
}

type CallbackFn = (input: unknown, call: CallContext) => unknown

/** 注册留下的回调（工具的执行、remote 的调用），宿主经 `callback` 按注册 id 调用。 */
const callbacks = new Map<number, CallbackFn>()
/** 进行中的回调调用 → 取消它的控制器（宿主不再等时发 `callback.cancel`）。 */
const calls = new Map<number, AbortController>()

let nextAbort = 1

/** 发一次可以取消的请求：`signal` 触发时发 `service.abort`，宿主丢掉这次调用并答复 `cancelled`。 */
function requestAbortable(method: string, params: object, signal: AbortSignal | undefined): Promise<any> {
  if (signal === undefined) return connection.request(method, params)
  if (signal.aborted) return Promise.reject(signal.reason as Error)
  const abort = nextAbort++
  const aborted = (): void => { connection.notify('service.abort', { abort }) }
  signal.addEventListener('abort', aborted, { once: true })
  return connection.request(method, { ...params, abort }).finally(() => { signal.removeEventListener('abort', aborted) })
}

function requestCall(params: object, signal: AbortSignal | undefined): Promise<any> {
  return requestAbortable('service.call', params, signal)
}

function callHost<S extends ServiceName, M extends MethodName<S>>(service: S, method: M, args: Spec<S, M>['args'], plugin?: string, signal?: AbortSignal): Promise<Spec<S, M>['output']> {
  return requestCall({ service, method, args, ...(plugin === undefined ? {} : { plugin }) }, signal)
}

/**
 * 正在激活的插件（插件名 → 它发出的工具、提示词、Skill 与命令注册的结果）：激活时等这些结果，有被拒绝的算加载失败。这几种被拒是插件写错了
 * （重名、保留名）；别的服务可能只是一时不可用（如没登录时 `ftaiMcp.provideFtaiServer`），插件照常加载。
 */
const activating = new Map<string, Promise<void>[]>()
/** 激活之后才轮到 apply 的插件（依赖的服务晚到）：它 apply 期间发出的注册结果，同上收集（见 `reportLateLoad`）。 */
const lateRegistrations = new Map<string, Promise<void>[]>()
const MUST_REGISTER = new Set(['tools', 'systemPrompt', 'skills', 'commands'])

/** 向宿主登记一项注册；返回的撤销函数通知宿主撤销。登记按发出顺序到达宿主、就地生效，不必等答复。 */
function registerOnHost(service: string, method: string, args: unknown[], plugin?: string, callback?: CallbackFn, preset?: string): RegisteredOnHost {
  const id = nextRegistration++
  if (callback !== undefined) callbacks.set(id, callback)
  // 做在 Agent 预设上的注册带上预设 id：宿主只对这个预设的会话生效（preset-scope.ts）
  const ready = connection.request('service.call', { service, method, args, registration: id, ...(plugin === undefined ? {} : { plugin }), ...(preset === undefined ? {} : { preset }) }).then(() => undefined, (error: unknown) => {
    callbacks.delete(id)
    fail(error)
    throw error
  })
  // 拒绝已经记了日志；要结果的调用方看 `ready`
  ready.catch(() => {})
  if (plugin !== undefined && MUST_REGISTER.has(service)) (activating.get(plugin) ?? lateRegistrations.get(plugin))?.push(ready)
  return Object.assign(disposer(id, () => { callbacks.delete(id) }), { ready })
}

connection.onRequest('callback', async (params) => {
  const { registration, call, stream, input } = params as { registration: number; call: number; stream?: true; input: unknown }
  const callback = callbacks.get(registration)
  if (callback === undefined) throw new ProtocolError('gone', 'registration was removed')
  const controller = new AbortController()
  calls.set(call, controller)
  // 流式调用的逐条结果先于这次答复发出，宿主按到达顺序收到
  const emit = stream === true ? (item: unknown) => { connection.notify('callback.item', { call, item }) } : () => { throw new Error('this call is not a stream') }
  try {
    return await callback(input, { signal: controller.signal, emit })
  } finally {
    calls.delete(call)
  }
})

connection.onNotify('callback.cancel', (params) => {
  const { call } = params as { call: number }
  calls.get(call)?.abort()
  calls.delete(call)
  iterations.cancel(call)
})

// ---- 宿主按批拉取的流（`llm/stream` 的监听者、自带流式实现的适配器）----

const iterations = new Iterations()
let nextDownstream = 1

/** `llm/stream` 的一个监听者：`next()` 每调用一次是一次新的下游；监听者刚撤销、通知还在路上时直接交给下游（不算它失败）。 */
function openListener(listener: number, point: keyof Points, chain: number, input: unknown, signal: AbortSignal): { iterable: unknown; subject?: AgentHandle | undefined } {
  const next = () => downstream(connection, chain, nextDownstream++, signal)
  const entry = listeners.get(listener)
  if (entry === undefined) return { iterable: next() }
  const args = [freezeDeep(input as object, signal), next]
  return { iterable: runListener(point, entry.listener, args), subject: subjectOf(point, args) }
}

connection.onRequest('iter.open', async (params) => {
  const { call, registration, listener, point, chain, input } = params as { call: number; registration?: number; listener?: number; point?: keyof Points; chain?: number; input: unknown }
  const controller = new AbortController()
  calls.set(call, controller)
  try {
    if (registration !== undefined) {
      const callback = callbacks.get(registration)
      if (callback === undefined) throw new ProtocolError('gone', 'registration was removed')
      const notStream = () => { throw new Error('this call pulls batches') }
      iterations.start(call, await callback(input, { signal: controller.signal, emit: notStream }))
    } else {
      const { iterable, subject } = openListener(listener as number, point as keyof Points, chain as number, input, controller.signal)
      iterations.start(call, await iterable, (step) => agentRuntime.initiators.run(subject, step))
    }
    // 开始之前宿主已经不要了（上面的 await 期间到的取消）
    if (controller.signal.aborted) iterations.cancel(call)
    return null
  } catch (error) {
    calls.delete(call)
    throw error
  }
})

connection.onRequest('iter.next', async (params) => {
  const { call } = params as { call: number }
  try {
    const batch = await iterations.next(call)
    if (batch.done) calls.delete(call)
    return batch
  } catch (error) {
    calls.delete(call)
    throw error
  }
})

/** 插件加载后的顶层 fiber → 插件名（宿主插件清单里的名字），调用宿主服务时据此标明调用方。 */
const pluginFibers = new WeakMap<object, string>()

/**
 * 插件声明的能力（宿主按包里的 `ftai.capabilities` 给出，docs/plugins/capabilities.md）。契约早于 2.3.0 的插件宿主不给，
 * 不在表里，当作全部声明了。宿主照样核对，这里只为在注册时就同步报错，作者开发时就能发现。
 */
const pluginCapabilities = new Map<string, ReadonlySet<string>>()

/** 监听这些扩展点要声明的能力（同宿主的 `Capability::for_point`）。 */
const POINT_CAPABILITIES: Readonly<Partial<Record<string, string>>> = {
  'tools/pre-execute': 'tools.intercept',
  'approval/request': 'approval.observe',
  'system-prompt/assemble': 'prompt.rewrite',
  'llm/stream': 'llm.rewrite',
}

/** 没声明就用要声明的接口时同步抛错，错误码同宿主。不归属插件的调用（经 `agent.ctx`）没有声明可查，不核对。 */
function requireCapability(ctx: Context, capability: string, what: string): void {
  const plugin = pluginOf(ctx)
  const declared = plugin === undefined ? undefined : pluginCapabilities.get(plugin)
  if (declared === undefined || declared.has(capability)) return
  throw Object.assign(new Error(`${plugin} uses ${what} without declaring "${capability}" in ftai.capabilities`), { code: 'plugin/capability-not-declared' })
}

function pluginOf(ctx: Context): string | undefined {
  let fiber = ctx.fiber
  for (;;) {
    const name = pluginFibers.get(fiber)
    if (name !== undefined) return name
    const parent = fiber.parent.fiber
    if (parent === fiber) return undefined
    fiber = parent
  }
}

const hostStreams = new HostStreams((stream) => { connection.notify('service.cancel', { stream }) })

connection.onNotify('service.item', (params) => {
  const { stream, item } = params as { stream: number; item: unknown }
  hostStreams.deliver(stream, item)
})

const host: HostPort = {
  call: (service, method, args, plugin, signal) => requestCall({ service, method, args, ...(plugin === undefined ? {} : { plugin }) }, signal),
  register: (service, method, args, plugin, callback, preset) => registerOnHost(service, method, args, plugin, callback === undefined ? undefined : (input, call) => callback(input, call.signal), preset),
  stream: (service, method, args, plugin, signal) => hostStreams.open(
    (stream) => connection.request('service.call', { service, method, args, stream, ...(plugin === undefined ? {} : { plugin }) }),
    signal,
  ),
  pluginOf,
  presetOf,
}

// ---- 给插件前端的 remote ----

/** 抛出的错误换成界面看的失败：`RemoteError`（按结构标记识别）原样带出，其余按 `remote/internal`，说明进日志。 */
function remoteFailure(error: unknown): { code: string; message: string; details: unknown } {
  const marked = error as { isRemoteError?: unknown; code?: unknown; message?: unknown; details?: unknown } | null
  if (typeof marked === 'object' && marked !== null && marked.isRemoteError === true && typeof marked.code === 'string') {
    return { code: marked.code, message: String(marked.message), details: marked.details ?? {} }
  }
  console.error('[plugin-runtime] remote method failed:', error)
  return { code: 'remote/internal', message: error instanceof Error ? error.message : String(error), details: {} }
}

/** 进行中的 remote 调用，插件经 `ctx.invocation` 读到（根上下文上的访问器，调用之外是 undefined）。 */
const invocations = new AsyncLocalStorage<RemoteCallInvocation>()

/** 插件名 → `命名空间.方法` → 参数的 schema（插件包的 remote 描述里的，见 {@link readRemoteParams}）。 */
const remoteParams = new Map<string, ReadonlyMap<string, unknown>>()

/**
 * 入口所在的包（往上最近的 package.json，同 Node 判断包的范围）`./remote` 导出的描述里各方法的参数：`ftai-plugin-remote`
 * 从参数类型生成，挂载时交给宿主，宿主调用前据此核对界面给的参数。没有这个导出、描述里没有参数（旧版生成器的产物）或读不了时
 * 为空，宿主不核对，插件照常加载。
 */
async function readRemoteParams(name: string, entry: string): Promise<ReadonlyMap<string, unknown>> {
  const params = new Map<string, unknown>()
  let dir = dirname(entry)
  while (!existsSync(join(dir, 'package.json'))) {
    if (dirname(dir) === dir) return params
    dir = dirname(dir)
  }
  try {
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { exports?: Record<string, unknown> }
    const target = manifest.exports?.['./remote']
    const path = typeof target === 'string' ? target : (target as { default?: unknown } | undefined)?.default
    if (typeof path !== 'string') return params
    const module = (await import(pathToFileURL(join(dir, path)).href)) as { default?: { namespaces?: { namespace: string; methods: { name: string; params?: unknown }[] }[] } }
    for (const { namespace, methods } of module.default?.namespaces ?? []) {
      for (const method of methods) if (Array.isArray(method.params)) params.set(`${namespace}.${method.name}`, method.params)
    }
  } catch (error) {
    console.error(`[plugin-runtime] cannot read the remote descriptor of ${name}; its remote arguments are not checked:`, error)
  }
  return params
}

/**
 * 挂载 remote 命名空间（`TypertRemoteService`）：界面的每次调用经注册的回调到这里，答复与流式的每一条都是
 * `{ ok, value | error }`，界面据此还原成 `RemoteResult`。方法带上插件包描述里的参数 schema，宿主据此核对参数。
 */
function mountRemote(ctx: Context, service: string, namespace: string, methods: readonly RemoteMethodEntry[], invoke: (method: string, args: unknown[], signal: AbortSignal) => unknown): () => void {
  const streams = new Set(methods.filter((method) => method.stream).map((method) => method.name))
  const plugin = pluginOf(ctx)
  const declared = remoteParams.get(plugin ?? '')
  const described = methods.map(({ name, stream }) => {
    const params = declared?.get(`${namespace}.${name}`)
    return { name, stream, ...params === undefined ? {} : { params } }
  })
  return registerOnHost('pluginRemote', 'mount', [namespace, described], plugin, (input, call) => {
    const { method, args } = input as RemoteInvocation
    // 整次调用都在它的上下文里：流式方法的方法体是在下面的迭代里才跑的
    return invocations.run({ request: { namespace, method, args }, service, signal: call.signal }, async () => {
      if (!streams.has(method)) {
        try {
          return { ok: true, value: await invoke(method, args, call.signal) }
        } catch (error) {
          return { ok: false, error: remoteFailure(error) }
        }
      }
      try {
        for await (const value of invoke(method, args, call.signal) as AsyncIterable<unknown>) {
          // 界面取消：停止迭代（for await 退出时调用迭代器的 return）
          if (call.signal.aborted) break
          call.emit({ ok: true, value })
        }
      } catch (error) {
        call.emit({ ok: false, error: remoteFailure(error) })
      }
      return null
    })
  })
}

// ---- 句柄：同一个 id 总是同一个对象 ----

/**
 * 会话句柄不变，句柄上的会话头跟着工作目录换。插件按 `session.header.cwd` 解析相对路径（同 0.12），它要是会话当前的
 * 工作目录：会话头没记目录（之后才设）、或之后换过目录时，都不能停在第一次见到会话时的样子。
 */
interface SessionEntry {
  readonly handle: SessionHandle
  header: SessionHeader
}

const sessions = new Map<string, SessionEntry>()

function sessionEntry(id: string): SessionEntry {
  let entry = sessions.get(id)
  if (entry === undefined) {
    const created: SessionEntry = {
      handle: createSessionHandle(id, () => created.header, sessionPort),
      header: Object.freeze({}),
    }
    entry = created
    sessions.set(id, entry)
  }
  return entry
}

/**
 * 宿主的 agent 句柄带的是会话头的目录（建会话时的），只在还不知道目录时补上；第一次见到会话可能是在 `session/event`
 * 里，那时没有目录。
 */
function sessionHandle(id: string, cwd?: string): SessionHandle {
  const entry = sessionEntry(id)
  if (cwd !== undefined && entry.header.cwd === undefined) entry.header = Object.freeze({ cwd })
  return entry.handle
}

/** 工具调用带着会话当前的工作目录（宿主这一步确认过的，同核心工具用的），以它为准。 */
function noteWorkingDirectory(id: string, cwd: string): void {
  const entry = sessionEntry(id)
  if (entry.header.cwd !== cwd) entry.header = Object.freeze({ cwd })
}

const sessionPort: SessionPort = {
  call: (method, args) => requestCall({ service: 'sessions', method, args }, undefined),
  list: () => requestCall({ service: 'agents', method: 'list', args: [] }, undefined),
  session: sessionHandle,
  register: (eventType, plugin, project) => registerOnHost('sessions', 'registerMessageProjection', [eventType], plugin, project),
  pluginOf,
  settled: (sessionId, seq) => projections.settled(sessionId, seq),
}

const agentPort = {
  call: (service: 'agents' | 'turn', method: string, args: unknown[], signal?: AbortSignal, plugin?: string) => requestCall({ service, method, args, ...(plugin === undefined ? {} : { plugin }) }, signal),
  stream: (service: 'turn', method: string, args: unknown[], signal: AbortSignal) => host.stream(service, method, args, undefined, signal),
  session: sessionHandle,
  pluginOf,
  get root() { return root },
}

const agentRuntime = new AgentRuntime(agentPort)

function agentHandle(ref: AgentRef): AgentHandle {
  return agentRuntime.handle(ref)
}

const toolRuntime = new ToolRuntime({
  register: (method, args, plugin, callback, preset) => registerOnHost('tools', method, args, plugin, callback, preset),
  presetOf,
  call: (method, args, plugin, signal) => requestCall({ service: 'tools', method, args, ...plugin === undefined ? {} : { plugin } }, signal),
  agentHandle,
  agentOf: (ctx) => agentRuntime.agentOf(ctx),
  pluginOf,
  noteWorkingDirectory,
  runAs: (agent, operation) => agentRuntime.initiators.run(agent, operation),
  listening: (point) => [...listeners.values()].some((entry) => entry.point === point),
})

/** SDK 另包一层的扩展点：宿主的载荷换成 0.12 写法的监听参数（漏写一个是类型错误）。 */
type WrappedPoint = { [P in keyof Points]: (typeof POINTS)[P]['wrapped'] extends true ? P : never }[keyof Points]

function wrappedArgs(point: WrappedPoint, input: unknown, signal: AbortSignal): unknown[] {
  switch (point) {
    case 'tools/pre-execute': return [toolRuntime.handle(input as WireExecution)]
    case 'tools/result': return toolRuntime.settledArgs(input as ToolSettled)
    // 这两个点的 `next` 与答复要翻译，在 `invoke` 里单独走
    case 'tools/execute':
    case 'tools/post-execute': throw new Error(`${point} is handled in invoke`)
    case 'agent/created': {
      const payload = input as AgentCreated
      return [{ agent: agentHandle(payload.agent), source: payload.source, signal }]
    }
    case 'agent/assistant-stream': {
      const payload = input as AssistantStream
      return [{ agent: agentHandle(payload.agent), frame: payload.frame }]
    }
    case 'session/event': {
      const payload = input as SessionEventNotice
      return [sessionHandle(payload.sessionId), payload.event]
    }
    case 'session/created':
    case 'session/disposed':
    case 'session/flush': {
      const session = input as AgentRef
      return [sessionHandle(session.id, session.cwd)]
    }
    case 'agent/disposed': return [{ agent: agentRuntime.retiredHandle((input as AgentDisposed).agent) }]
    case 'agent/status':
    case 'agent/error':
    case 'agent/inbox/inserted':
    case 'agent/inbox/claimed':
    case 'agent/inbox/discarded': {
      const payload = input as AgentStatusChange | AgentFailure | AgentInboxChange | AgentInboxClaimed
      return [{ ...payload, agent: agentHandle(payload.agent) }]
    }
    case 'agent/pre-step':
    case 'agent/request':
    case 'agent/request-error':
    case 'agent/turn-stopping': {
      const payload = input as PreStep | AgentRequest | AgentRequestError | TurnStopping
      return [{ ...payload, agent: agentHandle(payload.agent), signal }]
    }
    case 'fs/write-intent':
    case 'fs/edit-intent': {
      const payload = input as FsIntent
      return [knownTarget(payload.target), payload.execution && toolRuntime.handle(payload.execution)]
    }
    case 'fs/observed': {
      const payload = input as FsObserved
      return [knownTarget(payload.target), payload.observation, payload.execution && toolRuntime.handle(payload.execution)]
    }
    // next() 以这份载荷继续：监听者就地改 `assembly` 后再调用 next，下游看到改过的（同 0.12 的可变组装）
    case 'system-prompt/assemble': {
      const payload = input as SystemPromptAssemble
      const agent = payload.agent === undefined ? undefined : agentHandle(payload.agent)
      return [payload.assembly, { ...agent === undefined ? {} : { agent, scope: agent }, signal } satisfies AssembleContext]
    }
    // 流式瀑布不走这里：见 openListener
    case 'llm/stream': return [input]
    // `next` 与答复要翻译，在 `invoke` 里单独走
    case 'user-questions/request': throw new Error(`${point} is handled in invoke`)
    case 'approval/request': return [{ ...input as ApprovalRequestEvent, signal }]
  }
}

/** 监听参数：另包一层的按 0.12 写法换成句柄，其余是载荷原样。 */
function listenerArgs(point: keyof Points, input: unknown, signal: AbortSignal): unknown[] {
  return POINTS[point].wrapped ? wrappedArgs(point as WrappedPoint, input, signal) : [input]
}

/**
 * 扩展点的主语：另包一层的点都带 agent（`session/event` 带会话，`tools/pre-execute` 带工具调用，`fs/*` 带发起改动的工具调用，
 * 不是工具调用发起的没有；`system-prompt/assemble` 在第二个参数里，不带 agent 的显式组装没有）；其余的没有。
 */
function subjectOf(point: keyof Points, args: readonly unknown[]): AgentHandle | undefined {
  if (!POINTS[point].wrapped) return undefined
  if (isFsIntentPoint(point)) return (args[1] as ToolExecution | undefined)?.agent
  if (point === 'fs/observed') return (args[2] as ToolExecution | undefined)?.agent
  if (point === 'system-prompt/assemble') return (args[1] as AssembleContext).agent
  // 提问可以不属于任何会话
  if (point === 'user-questions/request') {
    const { sessionId } = args[0] as { sessionId?: string }
    return sessionId === undefined ? undefined : agentHandle({ id: sessionId })
  }
  // 模型调用：Agent 回路的属于那个 agent；插件自己的调用不属于任何 agent（`sessionId` 只是缓存的键）
  if (point === 'llm/stream') {
    const { agentLoop, sessionId } = args[0] as { agentLoop?: boolean; sessionId?: string }
    return agentLoop === true && sessionId !== undefined ? agentHandle({ id: sessionId }) : undefined
  }
  if (point === 'approval/request') return agentHandle({ id: (args[0] as ApprovalRequestEvent).sessionId })
  const first = args[0] as { agent?: AgentHandle; id?: string }
  return first.agent ?? agentHandle({ id: first.id as string })
}

/** 在主语作为发起者的上下文里调用监听者。 */
function runListener(point: keyof Points, listener: Listener, args: unknown[]): unknown {
  return POINTS[point].wrapped ? agentRuntime.initiators.run(subjectOf(point, args), () => listener(...args)) : listener(...args)
}

/**
 * `agent.ctx.on(...)` 的监听者：宿主的扩展点是全局的，这里只把这个 agent 的交给它；别的 agent 的，瀑布转给下一个，其余跳过。
 * 没有主语的点（如账号变化）不能挂在 agent 上。
 */
function forAgent(point: keyof Points, agent: string, listener: Listener): Listener {
  if (!POINTS[point].wrapped) throw new Error(`extension point ${point} has no agent; listen on the plugin's ctx instead of agent.ctx`)
  return (...args) => {
    if (subjectOf(point, args)?.id === agent) return listener(...args)
    return POINTS[point].kind === 'waterfall' || POINTS[point].kind === 'stream' ? (args.at(-1) as () => unknown)() : undefined
  }
}

// ---- 监听宿主的扩展点 ----

type Listener = (...args: any[]) => unknown
const listeners = new Map<number, { point: keyof Points; listener: Listener }>()
/** 观察类的点不等答复，没有取消；类型上给一个不会触发的信号。 */
const NEVER_ABORTED = new AbortController().signal

/**
 * `failClosed`：这个监听者失败（抛错、超时、插件进程不在）时按这个点的拒绝结论，插件进程重启期间它的拦截点照样算数；不给时
 * 失败当它没表态，宿主照常走下游。
 */
function listenOnHost(point: keyof Points, listener: Listener, prepend: boolean, plugin?: string, failClosed = false, preset?: string): () => void {
  const id = nextRegistration++
  listeners.set(id, { point, listener })
  // 插件名给宿主留痕用（如审批是谁答的），由运行时按调用方的作用域取，不是插件自报；做在预设上的只在这个预设的会话上调
  connection.request('listen', { listener: id, point, prepend, ...(plugin === undefined ? {} : { plugin }), ...(failClosed ? { failClosed } : {}), ...(preset === undefined ? {} : { preset }) }).catch(fail)
  return disposer(id, () => { listeners.delete(id) })
}

/**
 * `system-prompt/assemble` 的答复里没有 `tools` 时按没改工具处理：dsh 0.2.2-rc.1 起这个点的载荷不带 `tools`，照它写的监听者可能
 * 新建一个只有段、运行环境与变量的对象；宿主要的组装缺这一项会让这一轮以错误结束。补上它从 `next()` 拿到的，没调用 `next()` 时
 * 补上它收到的（监听者就地改过的也算）。不是对象的答复原样交给宿主，由宿主按形状不对处理。
 */
function keepTools(decided: unknown, received: PromptAssembly, downstream: unknown): unknown {
  if (typeof decided !== 'object' || decided === null || Array.isArray(decided)) return decided
  if ((decided as { tools?: unknown }).tools !== undefined) return decided
  const fromNext = typeof downstream === 'object' && downstream !== null ? (downstream as { tools?: unknown }).tools : undefined
  return { ...decided, tools: fromNext ?? received.tools }
}

connection.onRequest('invoke', async (params) => {
  const { listener, point, input, chain, call } = params as { listener: number; point: keyof Points; input: unknown; chain?: number; call?: number }
  const entry = listeners.get(listener)
  // 监听者刚撤销、通知还在路上：不算它失败（fail-closed 会否决一个无关的会话），交给下一个
  if (entry === undefined) return POINTS[point].kind === 'waterfall' ? await connection.request('next', { chain, input }) : null
  // 宿主不再等（这一轮取消或超时）时发 `callback.cancel`，触发监听者的 `signal`
  const controller = new AbortController()
  if (call !== undefined) calls.set(call, controller)
  try {
    if (point === 'tools/execute') return await toolRuntime.invokeExecute(entry.listener, input as WireExecution, controller.signal, (signal) => requestAbortable('next', { chain, input }, signal))
    if (point === 'tools/post-execute') return await toolRuntime.invokePost(entry.listener, input as ToolSettled, controller.signal, () => connection.request('next', { chain, input }))
    if (point === 'user-questions/request') {
      let called = false
      const next = () => {
        if (called) return Promise.reject(new Error('next() called multiple times'))
        called = true
        return connection.request('next', { chain, input }).then((decision) => answerOf(decision as AskUserQuestionDecision))
      }
      const request = { ...input as AskUserQuestionRequestEvent, signal: controller.signal }
      const { answers } = await runListener(point, entry.listener, [request, next]) as AskUserQuestionAnswer
      return { kind: 'answered', answers }
    }
    const args = listenerArgs(point, input, controller.signal)
    if (POINTS[point].kind === 'waterfall') {
      let called = false
      let downstream: unknown
      // 0.12 的 next() 不带参数，以原载荷继续；只能调用一次（同上游 cordis）。下游没有结论时 JSON 里是 null，插件看到的是 undefined
      const next = () => {
        if (called) return Promise.reject(new Error('next() called multiple times'))
        called = true
        return connection.request('next', { chain, input }).then((decided) => {
          downstream = decided
          return decided ?? undefined
        })
      }
      const listening = () => runListener(point, entry.listener, [...args, next])
      const decided = await (point === 'tools/pre-execute' ? toolRuntime.withSignal(input as WireExecution, controller.signal, listening) : listening())
      return point === 'system-prompt/assemble' ? keepTools(decided, (input as SystemPromptAssemble).assembly, downstream) : decided
    }
    await runListener(point, entry.listener, args)
    return null
  } finally {
    if (call !== undefined) calls.delete(call)
  }
})

connection.onNotify('emit', (params) => {
  const { listener, point, input } = params as { listener: number; point: keyof Points; input: unknown }
  const entry = listeners.get(listener)
  if (entry === undefined) return
  try {
    const result = runListener(point, entry.listener, listenerArgs(point, input, NEVER_ABORTED))
    if (result instanceof Promise) result.catch((error: unknown) => { console.error(`[plugin-runtime] ${point} listener failed:`, error) })
  } catch (error) {
    console.error(`[plugin-runtime] ${point} listener failed:`, error)
  }
})

// ---- 会话投影 ----

const projections = new ProjectionRuntime({
  events: (sessionId, fromSeq, toSeq) => callHost('sessions', 'events', [sessionId, fromSeq ?? null, toSeq ?? null]) as unknown as Promise<readonly SessionEvent[]>,
  follow: (listener) => { listenOnHost('session/event', listener, true) },
})

// ---- SDK 另包一层的服务（按调用方追踪：`this.ctx` 是调用者的上下文，注册随它撤销）----

installRuntime({
  mountRemote,
  async appendPluginRecord(session, type, data) {
    const seq = await callHost('sessions', 'appendPluginRecord', [session.id, type, data as JsonValue])
    // 本进程在跟随这个会话：等折叠追上这条记录再兑现
    await projections.settled(session.id, seq)
    return seq
  },
})

const root = new Context()
// cordis 默认的 logger 只写内存缓冲：不接 exporter 时 `ctx.logger` 的输出和 cordis 内部记的错误（晚激活的 apply 失败、
// effect 撤销失败）都会丢。写到 stderr，宿主把它收进日志；只输出调用方传来的内容，凭据不在这里读取或拼接
root.logger.exporter({
  colors: false,
  export: (message) => {
    console.error(`[${message.type}] ${message.name}:`, ...message.args.map((arg) => (typeof arg === 'string' ? arg : inspect(arg, { depth: 2 }))))
  },
})
// agent 的句柄在本进程里驻留，服务不跟随宿主的可用性：宿主那边的 Agent 核心不在时调用报 `unavailable`
root.plugin(agentsService(agentRuntime, agentPort))

root.plugin(sessionsService(sessionPort))
// 会话卸下：回收按它留的句柄、注册与投影。再用到它时从头再来（投影从日志重新折叠）
listenOnHost('agent/disposed', (payload: { agent: AgentHandle }) => {
  const { id } = payload.agent
  sessions.delete(id)
  projections.forget(id)
  void agentRuntime.forget(id)
}, true)

root.reflect.accessor('invocation', { get: () => invocations.getStore() })

// 外部应用的入口（`ftai app`）给的命令行、退出与启动信号。从根上下文取，声明依赖的插件马上就绪
const appReadiness = new AppReadiness()
root.provide('cmdlineArgs', appEntry.args)
root.provide('appExit', (code: number) => {
  // 用户的应用里 `appExit` 只记日志（宿主决定），别的插件照常启动
  if (appEntry.launched) appReadiness.abandon()
  connection.notify('app.exit', { code })
})
root.provide('appReady', appReadiness)
// 算不算启动成功由宿主定：它才知道这个进程之外的失败（没通过再核对的插件、绑在行上的核心插件）
connection.onNotify('app.ready', () => { appReadiness.commit() })

// ---- 只在这个进程里的服务 ----

const pluginEvents = new PluginEvents()
const credentialUpdates = new CredentialUpdates(host, pluginEvents, () => provided.has('credentials'))
const subprocesses = new SubprocessRuntime({
  started: (pid) => { connection.notify('subprocess.started', { pid }) },
  ended: (pid) => { connection.notify('subprocess.ended', { pid }) },
})
subprocesses.installExitHook()
root.plugin(subprocesses.service)

const dataPort = {
  pluginOf,
  emit: (plugin: string, event: string, ...args: unknown[]) => { pluginEvents.emit(plugin, event, ...args) },
}
/** 宿主给的插件数据目录（crates/plugin-host/src/data_dir.rs），存储、配置与 `ctx.localInstall` 共用。 */
function pluginDataDir(plugin: string): string {
  const dataDir = loaded.get(plugin)?.plugin.dataDir
  if (dataDir === undefined) throw new Error(`plugin ${plugin} has no data directory`)
  return dataDir
}
/** 宿主给的插件缓存目录（同上），只有 `ctx.localInstall` 用。 */
function pluginCacheDir(plugin: string): string {
  const cacheDir = loaded.get(plugin)?.plugin.cacheDir
  if (cacheDir === undefined) throw new Error(`plugin ${plugin} has no cache directory`)
  return cacheDir
}
const { storage, storageDomain } = storageServices({ ...dataPort, dataDirOf: pluginDataDir })
root.plugin(storageDomain)
root.plugin(storage)
root.plugin(localInstallService(
  { pluginOf, dataDirOf: pluginDataDir, cacheDirOf: pluginCacheDir },
  hostGiven.cli === undefined ? undefined : Object.freeze({ path: hostGiven.cli, env: hostGiven.cliEnv }),
))

function settingsPlan(entry: LoadedPlugin): SettingsPlan {
  return { name: entry.plugin.name, dataDir: entry.plugin.dataDir, base: entry.plugin.config, schema: entry.schema }
}

const settings = new PluginSettings({
  ...dataPort,
  planOf(plugin) {
    const entry = loaded.get(plugin)
    return entry === undefined ? undefined : settingsPlan(entry)
  },
  reload: scheduleReload,
})
root.plugin(settings.service)

// 插件的 HTTP：宿主给了对外端口才有（`FTAI_WEB_PORT`，宿主协议的端口）。路由在插件进程里分派，宿主把那个端口上宿主协议之外的
// 路径转过来，开始监听后把内部端口与暗号报给宿主
const webPort = Number(hostGiven.webPort)
if (Number.isInteger(webPort) && webPort > 0) {
  const web = new WebRuntime({
    port: webPort,
    listening: (port, secret) => { connection.notify('web.listening', { port, secret }) },
    requireRoutes: (ctx, what) => { requireCapability(ctx, 'web.routes', what) },
  })
  root.plugin(web.service)
  root.plugin(new WebConnection(root, web).service)
  web.start()
}

type ServiceClass = new (ctx: Context) => Service
type WrappedService = { [S in ServiceName]: (typeof SERVICES)[S]['wrapped'] extends true ? S : never }[ServiceName]

/**
 * SDK 另包一层的服务：宿主服务 → 在插件进程里提供的类（漏写一个是类型错误）。`pluginRemote` 没有对应的 cordis 服务，
 * 由 SDK 的 `TypertRemoteService` 经运行时直接挂载。
 */
const WRAPPERS: Record<WrappedService, ServiceClass | undefined> = {
  tools: toolRuntime.service,
  systemPrompt: systemPromptService({
    register: registerOnHost,
    call: (service, method, args, plugin, signal) => host.call(service, method, args, plugin, signal),
    pluginOf,
    presetOf,
    agentOf: (ctx) => agentRuntime.agentOf(ctx),
    handle: agentHandle,
    runAs: (agent, operation) => agentRuntime.initiators.run(agent, operation),
  }),
  sessions: sessionProjectionsService(projections),
  sessionPersistence: sessionPersistenceService(host, sessionProjectionCacheService(projections, { pluginOf, cacheDirOf: pluginCacheDir })),
  agentPresets: agentPresetsService(host, { agentOf: (ctx) => agentRuntime.agentOf(ctx) }),
  pluginRemote: undefined,
  fs: fileSystemService(host),
  fsWatch: undefined,
  attachments: attachmentsService(host),
  llm: llmService(host),
  agents: undefined,
  turn: undefined,
  workspaceRegistry: workspaceRegistryService(host),
  goals: goalsService(host),
  schedule: scheduleService(host),
  compaction: compactionService(host),
  subagents: subagentsService(host),
  jobs: jobsService(host, (ctx) => agentRuntime.agentOf(ctx)),
  userQuestions: userQuestionsService(host),
  web: webService(host),
  webSearch: undefined,
  skills: skillsService(host, (ctx) => agentRuntime.agentOf(ctx)),
  commands: commandsService(host, {
    agentOf: (ctx) => agentRuntime.agentOf(ctx),
    handle: (id) => agentHandle({ id }),
    runAs: (agent, operation) => agentRuntime.initiators.run(agent, operation),
  }),
  approval: approvalService(host),
  sandboxPolicy: sandboxPolicyService(host),
  sandbox: sandboxService(host),
  shell: shellService(host),
  credentials: credentialsService(host),
  messageFeeds: messageFeedsService(host),
}

/** 当前提供着的宿主服务 → 它在插件进程里的 fiber。 */
const provided = new Map<string, { dispose(): unknown }>()

// 宿主报告服务可用、不可用：提供或撤销插件进程里的同名服务，依赖它的插件随之启停（同 cordis 的依赖等待）
connection.onNotify('service.state', (params) => {
  const { service, available } = params as { service: string; available: boolean }
  if (!Object.hasOwn(SERVICES, service)) return
  const name = service as ServiceName
  if (!available) {
    void provided.get(name)?.dispose()
    provided.delete(name)
    return
  }
  if (provided.has(name)) return
  const spec = SERVICES[name]
  const plugin = spec.wrapped ? WRAPPERS[name as WrappedService] : proxyService(name, spec.methods, host)
  if (plugin !== undefined) provided.set(name, root.plugin(plugin) as unknown as { dispose(): unknown })
  // 还在听凭据事件、流已经断了的插件重新订阅
  if (name === 'credentials') credentialUpdates.resume()
})

// 插件监听宿主的扩展点：接管注册，转给宿主；撤销随插件的作用域
root.on('internal/listener', function (this: Context, name: string | symbol, listener: Listener, options: unknown) {
  if (typeof name === 'string' && OWN_EVENTS.has(name)) {
    const plugin = pluginOf(this)
    if (plugin === undefined) throw new Error(`${name} belongs to a plugin; listen on the plugin's ctx, not agent.ctx`)
    return this.fiber.effect(() => pluginEvents.listen(plugin, name, listener), `ctx.on(${name})`)
  }
  if (typeof name === 'string' && CREDENTIAL_EVENTS.has(name)) {
    const plugin = pluginOf(this)
    if (plugin === undefined) throw new Error(`${name} belongs to a plugin; listen on the plugin's ctx, not agent.ctx`)
    return this.fiber.effect(() => credentialUpdates.listen(plugin, name, listener), `ctx.on(${name})`)
  }
  if (typeof name !== 'string' || !Object.hasOwn(POINTS, name)) return undefined
  const point = name as keyof Points
  const required = POINT_CAPABILITIES[point]
  if (required !== undefined) requireCapability(this, required, `ctx.on('${point}')`)
  const agent = agentRuntime.agentOf(this)
  // `system-prompt/change` 与 `tools/change` 不分 agent（同 0.12：全局的变化影响每个作用域），在 `agent.ctx` 上照常收到
  const scoped = agent === undefined || point === 'system-prompt/change' || point === 'tools/change' ? listener : forAgent(point, agent, listener)
  // 观察策略在链尾决定、不调用 `next`，排在它后面的监听者永远轮不到：`fs/*-intent` 的 TS 监听者不论怎么写都排在最前
  const plugin = pluginOf(this)
  const settings = typeof options === 'object' && options !== null ? options as { prepend?: boolean; failClosed?: boolean } : undefined
  const failClosed = settings?.failClosed === true
  const preset = presetOf(this)
  if (isFsIntentPoint(point)) return this.fiber.effect(() => listenOnHost(point, fsIntentListener(point, scoped), true, plugin, failClosed, preset), `host listener ${name}`)
  const prepend = settings === undefined ? options === true : settings.prepend === true
  return this.fiber.effect(() => listenOnHost(point, scoped, prepend, plugin, failClosed, preset), `host listener ${name}`)
})

// cordis 只让插件的上下文取它声明过的服务，还要等上下文激活。`agent.ctx` 是宿主给的、同步就要能用（setup 与监听者里直接
// `agent.ctx.tools`），不声明也不等：同根上下文一样按名字取
root.on('internal/get', (ctx: Context, name: string, _error: Error, next: () => unknown) => (
  agentRuntime.agentOf(ctx) === undefined ? next() : ctx.reflect.get(name, false)
))

interface PluginEntry {
  name: string
  entry: string
  config?: unknown
  /** 同一个包里再加载的插件（`ftai.plugins`），与入口一起加载、一起撤销。 */
  rows?: { entry: string; config?: unknown }[]
  /** 停用的插件：记下、不加载，启用时再加载。 */
  disabled?: boolean
  /** 这个插件的数据目录，由宿主给出（目录名按包名编码，见 crates/plugin-host/src/data_dir.rs），这里不自己拼。 */
  dataDir?: string
  /** 这个插件的缓存目录，同上。 */
  cacheDir?: string
  /** 插件声明的能力；契约早于 2.3.0 的插件为 null，当作全部声明了（{@link pluginCapabilities}）。 */
  capabilities?: string[] | null
}

interface LoadedPlugin {
  readonly plugin: PluginEntry
  /** 当前的 fiber；停用或加载失败时为 undefined。 */
  fiber: { dispose(): unknown } | undefined
  /** 插件声明的 `Config`，加载时读到。 */
  schema: unknown
  /** 加载、撤销排成一队（见 {@link serial}）。 */
  queue: Promise<unknown>
  reloadPending: boolean
  /** 最新的开关：激活期间可能被 `ctx.loader` 改，排到时按它决定加载不加载。 */
  disabled: boolean
}

/** 装着的插件。 */
const loaded = new Map<string, LoadedPlugin>()

/**
 * 一个插件的加载与撤销一次只做一件：配置改动的重新加载是这个进程自己发起的，可能撞上宿主的启用、停用；不排队的话，
 * 停用之后晚到的加载结果会把插件带回来。
 */
function serial<T>(entry: LoadedPlugin, operation: () => Promise<T>): Promise<T> {
  const result = entry.queue.then(operation)
  entry.queue = result.catch(() => {})
  return result
}

/**
 * 配置改了：重新加载这个插件（撤销再激活）。发起方常常就是这个插件自己（`ctx.settings.update` 还在它的调用栈上），所以另起一轮，
 * 连续的几次改动合成一次。失败经 `plugin.loaded` 交给宿主，插件页才看得到。
 */
function scheduleReload(name: string): void {
  const entry = loaded.get(name)
  if (entry === undefined || entry.reloadPending || exiting !== undefined) return
  entry.reloadPending = true
  setImmediate(() => {
    void serial(entry, async () => {
      entry.reloadPending = false
      if (entry.fiber === undefined || exiting !== undefined) return
      try {
        await entry.fiber.dispose()
        entry.fiber = undefined
        entry.fiber = await load(entry)
        connection.notify('plugin.loaded', { name })
      } catch (error) {
        const failure = failureOf(name, error)
        console.error(`[plugin-runtime] ${failure.message}`)
        connection.notify('plugin.loaded', { name, failure })
      }
    })
  })
}

/**
 * 依赖的服务晚到、激活之后才 apply 的插件：`load` 已经返回，失败不会经它上报。这里跟着 fiber 的状态：apply 期间收集注册结果，
 * 落定时 apply 抛错（FAILED）或有注册被拒，都经 `plugin.loaded` 带 failure 上报，与激活期间的失败同等对待。
 * fiber 在 `load` 里刚创建时的状态变化发生在 `pluginFibers` 登记之前或 `activating` 期间，由 `load` 自己处理，这里跳过。
 */
// cordis 的 `FiberState` 是 const enum，这里取用到的几个值
const FIBER_ACTIVE = 2
const FIBER_FAILED = 3
const FIBER_LOADING = 1
const FIBER_UNLOADING = 5

root.on('internal/status', (fiber: Fiber) => {
  const name = pluginOf(fiber.ctx)
  if (name === undefined || activating.has(name)) return
  if (fiber.state === FIBER_LOADING) {
    if (!lateRegistrations.has(name)) lateRegistrations.set(name, [])
    return
  }
  // apply 抛错时 cordis 先转到卸载中（UNLOADING），卸完才落到 FAILED，所以只在终态（ACTIVE、FAILED、PENDING、DISPOSED）结算
  const registrations = lateRegistrations.get(name)
  if (registrations === undefined || fiber.state === FIBER_UNLOADING) return
  lateRegistrations.delete(name)
  if (fiber.state === FIBER_FAILED) void fiber.await().catch((error: unknown) => { reportLateLoad(name, error) })
  else if (fiber.state === FIBER_ACTIVE) {
    void Promise.allSettled(registrations).then((results) => {
      const rejected = results.find((result) => result.status === 'rejected')
      if (rejected !== undefined) reportLateLoad(name, rejected.reason)
    })
  }
})

function reportLateLoad(name: string, error: unknown): void {
  const failure = failureOf(name, error)
  console.error(`[plugin-runtime] ${failure.message}`)
  connection.notify('plugin.loaded', { name, failure })
}

/** 一个插件加载失败：稳定的错误码与参数，界面据此翻译（插件页）。 */
interface LoadFailure {
  name: string
  code: 'service_unavailable' | 'load_failed'
  message: string
  /** `service_unavailable` 时：缺的服务与对照表里的替代或由谁提供。 */
  service?: string
  replacement?: string
}

class LoadError extends Error {
  constructor(readonly failure: LoadFailure) {
    super(failure.message)
  }
}

/** 插件声明的依赖（cordis 的 `inject`）：数组或对象里的每个键都算。cordis rc.12 对 `{ x: false }`、`{ required: false }` 同样要求实现存在，没有「可选」。 */
function requiredServices(plugin: unknown): string[] {
  const inject = (plugin as { inject?: unknown } | null)?.inject
  if (Array.isArray(inject)) return inject.filter((name): name is string => typeof name === 'string')
  if (typeof inject !== 'object' || inject === null) return []
  return Object.keys(inject)
}

/** 现在能注入的服务：宿主表里的（可用不可用都算，不可用时插件等它）、运行时自己的、其他插件已经提供的。 */
function knownService(name: string): boolean {
  return Object.hasOwn(SERVICES, name) || name === 'sessionProjections' || name === 'agents' || root.get(name) !== undefined
}

/**
 * 插件依赖的服务里有 0.12 写法里有、SDK 不提供（对照表里不再提供或宿主尚未提供）的：加载前就失败，提示写明服务名与替代，
 * 而不是让 cordis 一直等一个不会出现的服务。表里没有的名字照常等待（可能由别的插件提供）。
 */
function checkServices(name: string, plugin: unknown): void {
  for (const service of requiredServices(plugin)) {
    if (knownService(service)) continue
    const entry = portingOf(`ctx.${service}`)
    if (entry === undefined) continue
    // `changed` 且 SDK 里不再是 `ctx.<名>` 的（如 typert，改为继承 SDK 的类）：inject 它永远等不到，不报就是静默挂起
    const replaced = entry.status === 'changed' && entry.sdk?.startsWith('ctx.') !== true
    if (entry.status !== 'pending' && entry.status !== 'removed' && !replaced) continue
    throw new LoadError({
      name,
      code: 'service_unavailable',
      message: `plugin ${name} depends on ctx.${service}, which this version does not provide: ${entry.note ?? ''}`,
      service,
      ...(entry.note === undefined ? {} : { replacement: entry.note }),
    })
  }
}

/** 读一个入口模块，读好时先查它依赖的服务。 */
async function definitionOf(name: string, entry: string): Promise<{ Config?: unknown }> {
  const module = (await import(pathToFileURL(entry).href)) as { default?: unknown }
  const definition = (module.default ?? module) as { Config?: unknown }
  checkServices(name, definition)
  return definition
}

async function load(entry: LoadedPlugin): Promise<{ dispose(): unknown }> {
  const { plugin } = entry
  const definition = await definitionOf(plugin.name, plugin.entry)
  // 插件的服务在激活时挂载 remote 命名空间，先读好参数的 schema
  remoteParams.set(plugin.name, await readRemoteParams(plugin.name, plugin.entry))
  entry.schema = definition.Config
  // 宿主给的配置与插件自己的配置文档：都没有时声明了 `Config` 的按空配置校验，取它的默认值；有必填项时加载失败，报 `invalid config`
  const config = settings.configFor(settingsPlan(entry))
  // 清单里的其余行（`ftai.plugins`）先都读好：读不了或缺服务时一行也不挂。配置只有写在清单里的这一份，配置文档只管入口这一行
  const rows = await Promise.all((plugin.rows ?? []).map(async (row) => {
    const rowDefinition = await definitionOf(plugin.name, row.entry)
    return { definition: rowDefinition, config: row.config ?? (rowDefinition.Config === undefined ? undefined : {}) }
  }))
  const registrations: Promise<void>[] = []
  activating.set(plugin.name, registrations)
  const fibers: (PromiseLike<unknown> & { dispose(): unknown })[] = []
  const group = {
    dispose: async () => {
      for (const fiber of [...fibers].reverse()) await fiber.dispose()
    },
  }
  try {
    // 身份都算这个插件：`pluginOf` 沿 fiber 往上找到的是它，配额、归属与数据目录都合在一起。模块不是插件时 `root.plugin` 同步抛错，
    // 已经挂上的行要一起撤销
    if (plugin.capabilities == null) pluginCapabilities.delete(plugin.name)
    else pluginCapabilities.set(plugin.name, new Set(plugin.capabilities))
    for (const row of [{ definition, config }, ...rows]) {
      const fiber = root.plugin(row.definition as never, row.config as never)
      pluginFibers.set(fiber.ctx.fiber, plugin.name)
      fibers.push(fiber as unknown as PromiseLike<unknown> & { dispose(): unknown })
    }
    const settled = await Promise.allSettled(fibers)
    // 同 0.12 的重名在注册处抛错：工具、提示词段被拒绝时不留一个缺了东西、看上去正常的插件
    const rejected = [...settled, ...await Promise.allSettled(registrations)].find((result) => result.status === 'rejected')
    if (rejected !== undefined) throw rejected.reason as Error
  } catch (error) {
    await group.dispose()
    throw error
  } finally {
    activating.delete(plugin.name)
  }
  return group
}

function failureOf(name: string, error: unknown): LoadFailure {
  if (error instanceof LoadError) return error.failure
  return { name, code: 'load_failed', message: error instanceof Error ? error.message : String(error) }
}

/** 逐个激活启用着的插件；一个插件加载失败不影响其余的，失败交给宿主（插件页显示）。 */
connection.onRequest('activate', async (params) => {
  const { plugins } = params as { plugins: PluginEntry[] }
  // 先全部登记：激活期间插件可能经 `ctx.loader` 开关还没轮到的插件，下面按最新的开关加载
  const entries = plugins.map((plugin) => {
    const entry: LoadedPlugin = { plugin, fiber: undefined, schema: undefined, queue: Promise.resolve(), reloadPending: false, disabled: plugin.disabled === true }
    loaded.set(plugin.name, entry)
    return entry
  })
  // 服务可能要先从宿主读快照（`ctx.attachments.imageLimits`）：等它们就绪，插件才在这次激活里用得上，不会在答复之后才激活
  await Promise.allSettled(provided.values())
  const failed: LoadFailure[] = []
  for (const entry of entries) {
    try {
      await serial(entry, async () => { if (!entry.disabled) entry.fiber ??= await load(entry) })
    } catch (error) {
      const failure = failureOf(entry.plugin.name, error)
      console.error(`[plugin-runtime] ${failure.message}`)
      failed.push(failure)
    }
  }
  return { failed }
})

// 运行中停用、启用：撤销或重新加载插件的 fiber，它的注册随之撤销或恢复；进程与宿主都不重启
connection.onRequest('plugins.disable', async (params) => {
  const { name } = params as { name: string }
  const entry = loaded.get(name)
  if (entry === undefined) throw new ProtocolError('unknown_plugin', `plugin ${name} is not installed`)
  entry.disabled = true
  await serial(entry, async () => {
    await entry.fiber?.dispose()
    entry.fiber = undefined
  })
  return null
})

connection.onRequest('plugins.enable', async (params) => {
  const { name } = params as { name: string }
  const entry = loaded.get(name)
  if (entry === undefined) throw new ProtocolError('unknown_plugin', `plugin ${name} is not installed`)
  entry.disabled = false
  try {
    await serial(entry, async () => { if (!entry.disabled) entry.fiber ??= await load(entry) })
  } catch (error) {
    const failure = failureOf(name, error)
    throw new ProtocolError(failure.code, failure.message)
  }
  return null
})

// ---- 进程结束之前 ----

/** `exit` 监听者最多等多久：一个不返回的监听者不能挡住别的插件的清理。 */
const EXIT_LISTENERS_MS = 1000
/** 撤销各插件最多等多久。两段加起来要小于宿主等的 3 秒（`EXIT_TIMEOUT`，crates/plugin-host/src/lib.rs），留出答复的时间。 */
const EXIT_DISPOSE_MS = 1500

/** 等 `task`，最多 `ms` 毫秒。失败只记日志：收尾不因为一个插件停下。 */
function within(task: Promise<unknown>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    void task.catch((error: unknown) => { console.error('[plugin-runtime] plugin process wind-down:', error) }).finally(() => {
      clearTimeout(timer)
      resolve()
    })
  })
}

let exiting: Promise<void> | undefined

/**
 * 收尾：通知 `exit`，撤销各插件（`ctx.effect` 的清理得以运行，存储的写链落盘），都有时限，不拖慢应用退出。到时还没退出的子进程组
 * 直接强杀：宿主接下来硬杀这个进程时，它们就成了没人管的孤儿。只做一次，进程不自己退出，由宿主结束。
 */
function windDown(): Promise<void> {
  exiting ??= (async () => {
    agentRuntime.exiting = true
    await within(root.parallel('exit', 'SIGTERM'), EXIT_LISTENERS_MS)
    await within(Promise.allSettled([...loaded.values()].map((entry) => serial(entry, async () => {
      await entry.fiber?.dispose()
      entry.fiber = undefined
    }))), EXIT_DISPOSE_MS)
    subprocesses.killAll()
  })()
  return exiting
}

connection.onRequest('exit', () => windDown())

// stdin 结束说明宿主已经不在了（崩溃或被强杀）：没有人会来结束这个进程，收完尾自己退出，不留孤儿
protocolInput.once('end', () => { void windDown().finally(() => { process.exit(0) }) })

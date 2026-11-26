/**
 * 工具执行管线给插件的写法（0.12 `tools` 的 `ToolExecutionResult`、`PostToolDecision`、`ctx.tools.guard` 与 `execute` 的参数、工具卡片的视图）。
 * 线上的类型在 generated.ts；这里是 SDK 另包的一层，由插件运行时翻译（`packages/plugin-runtime/src/tools.ts`）。
 */
import type { JsonValue, ToolContent, ToolFailure, UserMessage } from './generated.ts'
import type { AgentHandle, ToolExecution } from './index.ts'

/**
 * 成功的结果（0.12 的 `ToolExecutionSuccess`）。形状有变：`value` 只在插件进程里有，核心工具没有，所以是可选的；`content` 只有文本与
 * 已存进附件存储的图片。
 */
export interface ToolExecutionSuccess {
  readonly isError: false
  /** 工具体返回的结果值（按 `output.schema` 校验过），不写进会话。核心工具没有。 */
  readonly value?: JsonValue
  readonly content: readonly ToolContent[]
  readonly error?: never
  readonly meta?: JsonValue
  readonly additionalContexts?: UserMessage[]
  /** 这一批结果记下之后结束这一轮。 */
  readonly concludesTurn?: true
}

/** 失败的结果（0.12 的 `ToolExecutionFailure`）。 */
export interface ToolExecutionFailure {
  readonly isError: true
  readonly error: ToolFailure
  readonly value?: never
  readonly content: readonly ToolContent[]
  readonly meta?: JsonValue
  readonly additionalContexts?: UserMessage[]
  readonly concludesTurn?: never
}

/** 一次工具调用的结果（0.12 的 `ToolExecutionResult`）。 */
export type ToolExecutionResult = ToolExecutionSuccess | ToolExecutionFailure

/**
 * `tools/post-execute` 的结论（0.12 的 `PostToolDecision`）：收下、换内容或换结果值、拦下，都可以追加下一次请求的上下文。形状有变：换
 * `value` 只对 TS 插件的工具有效（要用工具自己的 `output` 校验与渲染），核心工具没有 `output`，换它算监听者失败。
 */
export type PostToolDecision =
  | { readonly kind: 'accept'; readonly content?: readonly ToolContent[]; readonly value?: never; readonly additionalContexts?: UserMessage[] }
  | { readonly kind: 'accept'; readonly value: JsonValue; readonly content?: never; readonly additionalContexts?: UserMessage[] }
  | { readonly kind: 'block'; readonly feedback: readonly ToolContent[]; readonly additionalContexts?: UserMessage[] }

/**
 * 只能拒绝的关口（0.12 的 `ToolGuard`）：给出理由即拒绝，`undefined` 不改变结论。形状有变：可以是异步的；抛错、超时或插件进程不在时
 * 当它没表态（0.12 按拒绝），要按拒绝时注册带 {@link ToolGuardOptions.failClosed}。
 */
export type ToolGuard = (execution: Readonly<ToolExecution>) => string | undefined | Promise<string | undefined>

/** `ctx.tools.guard` 的选项。 */
export interface ToolGuardOptions {
  /** 失败即拒绝：关口抛错、超时或插件进程不在时拒绝这次调用，插件进程重启期间照样算数。不给时失败当它没表态。 */
  readonly failClosed?: boolean
}

/** `ctx.tools.execute` 的参数（0.12 的 `ToolExecutionInput`）。形状有变：`agent` 必填，工具的可见范围、权限与沙箱都按它的会话算。 */
export interface ToolExecutionInput {
  readonly callId: string
  /** 根调用的 id：嵌套调用传 `exec.rootCallId`，根调用不传。 */
  readonly rootCallId?: string
  readonly name: string
  /** 可以写成 JSON 的参数。 */
  readonly arguments: unknown
  readonly agent: AgentHandle
  /** 同 0.12 由调用方持有的取消：工具体里调用时传 `exec.signal`，这一轮取消时嵌套的调用才跟着停。 */
  readonly signal: AbortSignal
}

/** `ctx.tools.executionMode` 的参数：调用的名字与参数，`agent` 给出时按它看到的工具判定。 */
export interface ToolExecutionModeInput {
  readonly name: string
  readonly arguments: unknown
  readonly agent?: AgentHandle
}

/** `presentResult` 拿到的结果（0.12 的 `ToolResult`）。 */
export interface ToolPresentedResult {
  readonly content: readonly ToolContent[]
  readonly isError: boolean
  readonly meta?: JsonValue
}

// ---- 工具卡片的视图（同 0.12 `tools` 的 presentation）----

export type ToolCallKind = 'read' | 'edit' | 'delete' | 'move' | 'search' | 'execute' | 'fetch' | 'other'

export interface FileLocation {
  path: string
  line?: number
}

export interface FileDiff {
  path: string
  oldText: string | null
  newText: string
}

/** 待定的通用卡片。 */
export interface GenericCallView {
  card: 'generic'
  /** 卡片上一直显示的短标题，说明这次调用在做什么。 */
  title: string
  kind?: ToolCallKind
  rawInput?: JsonValue
  content?: ToolContent[]
  locations?: FileLocation[]
}

export interface TerminalCallView {
  card: 'terminal'
  title: string
  description?: string
  cwd?: string
}

export interface DiffCallView {
  card: 'diff'
  title: string
  diffs: FileDiff[]
  locations?: FileLocation[]
}

/** 工具卡片按参数的待定视图。形状有变：界面现在只用 `title`，其余字段随会话记下，不支持的卡片按通用卡片显示（同 0.12 说明里不支持的界面）。 */
export type ToolCallView = GenericCallView | TerminalCallView | DiffCallView

/** 完成的通用卡片：`title` 换标题，`content` 里的文本换展开时看到的结果（给模型的内容不变）。 */
export interface GenericResultView {
  card: 'generic'
  title?: string
  content?: ToolContent[]
}

export interface TerminalResultView {
  card: 'terminal'
  title?: string
  output?: string
  exitCode?: number
  signal?: string
}

export interface DiffResultView {
  card: 'diff'
  title?: string
  diffs: FileDiff[]
}

export interface SearchLineMatch {
  lineNumber: number
  line: string
}

export interface SearchFileMatches {
  path: string
  matches: SearchLineMatch[]
}

export interface SearchMatchesResultView {
  card: 'search'
  shape: 'matches'
  title?: string
  files: SearchFileMatches[]
  truncated: boolean
  total: number
}

export interface SearchPathsResultView {
  card: 'search'
  shape: 'paths'
  title?: string
  paths: string[]
  truncated: boolean
  total: number
}

export type SearchResultView = SearchMatchesResultView | SearchPathsResultView

export interface ReadFileLine {
  number: number
  text: string
}

export interface ReadResultView {
  card: 'read'
  title?: string
  path: string
  offset: number
  lines: ReadFileLine[]
  totalLines: number
  lang?: string
  content?: ToolContent[]
}

export interface WebSource {
  url: string
  title?: string
  snippet?: string
  publishedAt?: string
}

export interface WebSearchResultView {
  card: 'web'
  kind: 'search'
  title?: string
  sources: WebSource[]
  answer?: string
  truncated: boolean
}

export interface WebFetchResultView {
  card: 'web'
  kind: 'fetch'
  title?: string
  url: string
  statusCode: number
  truncated: boolean
}

export type WebResultView = WebSearchResultView | WebFetchResultView

/** 工具卡片按结果的完成视图。形状有变：界面现在只用 `title` 与通用卡片的 `content`，见 {@link ToolCallView}。 */
export type ToolResultView = GenericResultView | TerminalResultView | DiffResultView | SearchResultView | ReadResultView | WebResultView

declare module 'cordis' {
  interface EventOptions {
    /**
     * 宿主扩展点的监听者失败（抛错、超时、插件进程不在、答复形状不对）时按这个点的拒绝结论，插件进程重启期间它的拦截点
     * （`tools/pre-execute`、`tools/execute`、`tools/post-execute`）照样算数。不给时失败当它没表态，宿主照常走下游；0.12 是失败
     * 即拒绝。
     */
    failClosed?: boolean
  }
}

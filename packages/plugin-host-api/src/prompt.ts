/**
 * 系统提示词（0.12 的 `ctx.systemPrompt`，0.12 的 `system-prompt` 包）：名字与写法照 0.12。
 *
 * 与 0.12 不同的地方：
 * - 组装在宿主上，插件在另一个进程：函数形式的段、运行环境段、变量与工具提供者在每一步组装之前经回调取好，可以返回 Promise；取值失败或
 *   超时（30 秒）时这一轮以错误结束，不会缺段或少工具地继续；
 * - `{{变量}}` 只在写了 `interpolate: true` 的段与运行环境段里替换，不写时文本原样保留（0.12 不写就替换）；
 * - 运行环境段不写 `required` 时不可收起（0.12 不写就能收起），写 `required: false` 才是可选的；沙箱与审批说明的名字保留给宿主；
 * - `tools` 与 `system-prompt/assemble` 给出的工具都要有执行者：名字得是这个 agent 看得到的工具（`ctx.tools.register` 注册的），否则这一轮
 *   以错误结束。0.12 只给 schema 的工具到调用时才报 `UNKNOWN_TOOL`；同名的 schema 同 0.12 不去重；
 * - `refreshContext` 跨进程，返回 Promise；`AssembleContext` 只有 `agent`、`scope`、`signal`，插件自己加的字段不跨进程。
 * @module
 */
import type { AgentHandle } from './index.ts'
import type { PromptAssembly, ToolProviderResult } from './generated.ts'

/** 提示词段的位置（与 Rust 宿主及内置插件的段顺序保持一致）。 */
export const SECTION_ORDERS = {
  DEPLOYMENT_PERSONA_PREFIX: 0,
  RESPONSE_STYLE: 2,
  FILE_REFERENCE: 900,
  TOOL_BASH: 1000,
  TOOL_PWSH: 1010,
  TOOL_READ: 1100,
  TOOL_WRITE: 1200,
  TOOL_EDIT: 1300,
  TOOL_GLOB: 1400,
  TOOL_GREP: 1500,
  TOOL_JOBS: 1600,
  TOOL_WEB_SEARCH: 2000,
  TOOL_WEB_FETCH: 2100,
  TOOL_GOAL: 2400,
  TOOL_SUBAGENT: 2800,
  MCP_SERVERS: 3100,
  TOOL_MEMORY: 3110,
  TOOL_BROWSER: 3120,
  TOOL_BROWSER_CONFIRMATION: 3121,
  TOOL_DATA_SOURCES: 3130,
  TOOL_VISUALIZE: 3135,
  TOOL_COMPUTER_USE: 3140,
  TOOLS_SDK: 5000,
  ORCHESTRATOR_PROTOCOL: 9000,
  DEPLOYMENT_PERSONA_SUFFIX: 10200,
} as const

/** 运行环境段的位置（同 0.12）。 */
export const CONTEXT_ORDERS = {
  WORKING_DIRECTORY: 100,
  SANDBOX_POLICY: 110,
  APPROVAL_POLICY: 115,
  SUBAGENT_DELEGATION: 120,
} as const

export type PromptSectionOrderName = keyof typeof SECTION_ORDERS
export type PromptContextOrderName = keyof typeof CONTEXT_ORDERS

/** 一次组装的上下文：取值函数与 `system-prompt/assemble` 的监听者收到它。 */
export interface AssembleContext {
  /** 这次组装所属的 agent；不带 agent 的显式组装里没有，只有全局的注册参与。 */
  readonly agent?: AgentHandle
  /** 同 `agent`（0.12 的作用域键）。 */
  readonly scope?: AgentHandle
  /** 宿主不再等这次组装（这一轮取消或超时）时触发，只对这一次有效。 */
  readonly signal?: AbortSignal
}

/** 取值函数：同 0.12，另外可以返回 Promise。 */
type Provide<T> = (context: AssembleContext) => T | Promise<T>

export interface PromptSection {
  /** 同一层（全局，或同一个 agent）里重名时注册失败；agent 的段遮蔽同名的全局段。 */
  readonly name: string
  /** 整数，小的在前；相同时按名字。 */
  readonly order: number
  readonly text: string | Provide<string>
  /** 写 true 才替换 `{{变量}}`。引用写错、没有定义或这一步没有值时这一轮以错误结束。 */
  readonly interpolate?: boolean
  /** 这一段就是完整的系统提示；同时生效的多于一段时这一轮以错误结束。 */
  readonly complete?: boolean
}

export interface PromptContext {
  readonly name: string
  readonly order: number
  /** 空串表示这一步没有这一段。 */
  readonly text: string | Provide<string>
  readonly interpolate?: boolean
  /** 写 false 才是可选的段：能被 `suppressRuntimeContext` 收起，能被 `system-prompt/assemble` 去掉。 */
  readonly required?: boolean
}

export interface SystemPromptService {
  section(section: PromptSection): () => void
  getSectionOrder(name: PromptSectionOrderName): number
  getContextOrder(name: PromptContextOrderName): number
  context(context: PromptContext): () => void
  /** 收起可选的运行环境段（沙箱与审批的说明不可收起），在 `agent.ctx` 上调用时只对那个 agent 生效。 */
  suppressRuntimeContext(): () => void
  /** 每一步取一次；给出的名字必须是这个 agent 看得到的工具。 */
  tools(provider: Provide<ToolProviderResult>): () => void
  /** 名字要符合 `[a-z][a-z0-9_]*`。可以返回 undefined：引用它的段让这一轮以错误结束。 */
  variable(name: string, provider: Provide<string | undefined>): () => void
  /** 形状有变：0.12 里是同步的。按已接受的组装刷新运行环境段。 */
  refreshContext(assembly: PromptAssembly, context?: AssembleContext): Promise<PromptAssembly>
  /** 只读地组装一次：取值、跑瀑布，不写会话。`context.scope` 给出 agent，不给时只有全局的注册。 */
  assemble(context?: AssembleContext): Promise<PromptAssembly>
}

declare module 'cordis' {
  interface Events {
    /**
     * 每一步组装之前的瀑布：调用 `next` 得到下游的组装，返回值就是这次的组装，可以改身份段（`deployment:persona-prefix`）。之后宿主恢复完整段；没有完整段时回复语言段
     * （`deployment:reply-language`）原样固定回身份段之后，改写、去掉都不生效；运行环境段按注册的取值
     * 刷新（改文字不生效），只有瀑布加上的段保留，去掉的不可收起的段补回；工具只认有执行者的。超时（60 秒）或插件进程不在时这一轮以错误结束。
     */
    'system-prompt/assemble'(assembly: PromptAssembly, context: AssembleContext, next: () => Promise<PromptAssembly>): Promise<PromptAssembly> | PromptAssembly
  }
}

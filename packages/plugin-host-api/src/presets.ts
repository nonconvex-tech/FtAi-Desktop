/**
 * Agent 预设（0.12 的 `ctx.agentPresets`）：有名字的一份组合，新会话在建立时定下，第一轮
 * 之前可以换，之后锁定。内置的是 `ftai`；插件注册的预设可以换掉身份段、收起模型能看到的工具，`plugins` 里的插件只对这个预设的
 * 会话生效。默认预设只由用户在设置里改。注册预设要在 `ftai.capabilities` 里声明 `presets.register`。
 *
 * 形状有变：
 * - 定义用 FtAi 的写法（{@link PresetDefinition}）：dsh 的插件行（`{ name: '@deepseek-ai/dsh-persona', config }` 这类）不认，换成
 *   `persona`、`tools`，自带的 `.mjs` 行换成 import 进来的插件放进 `plugins`。
 * - 同步读取变成 Promise：`defaultId`、`composedPreset()`、`presetForSession()`、`composeFrom()`。
 * - 开始过一轮的会话锁定：`recompose()` 同 `select()`，开始过的以 `agent-preset/locked` 拒绝。
 * - 不提供 `serviceFor()`、`inspectCompositions()`、`readDocument()`、`acquireScope()`、`compositionInventory()`：一个预设没有自己的
 *   一棵插件树，`plugins` 里的插件同别的插件一样只有一份。
 * @module @ftai/plugin-host-api/presets
 */
import type { Context, Plugin } from 'cordis'
import type { AgentPresetRoster, ToolFilter } from './generated.ts'

/** 只对这个预设的会话生效的插件：插件本身，或 `[插件, 配置]`。 */
export type PresetPlugin = Plugin | readonly [Plugin, unknown]

/** 一个预设的定义（0.12 的 `PresetDefinition`，形状有变，见模块说明）。 */
export interface PresetDefinition {
  readonly id: string
  readonly name?: string
  readonly description?: string
  /** 列表里的顺序，小的在前。 */
  readonly order?: number
  /** 换掉身份段（顶层会话的；子 agent 照旧按委派给的身份）。回复语言规则不变。 */
  readonly persona?: string
  /** 模型能看到哪些工具（同 `agent.ctx.tools.restrict`）。 */
  readonly tools?: ToolFilter
  /** 在这个预设上 apply 的插件：它们按会话生效的注册（工具、提示词段等）与按会话的监听只对这个预设的会话生效。 */
  readonly plugins?: readonly PresetPlugin[]
}

/** 名册里的一个预设（0.12 的 `AgentPreset`）。FtAi 的预设没有激活失败，`broken` 总是没有。 */
export interface AgentPreset {
  readonly id: string
  readonly name?: string
  readonly description?: string
  readonly order?: number
  readonly broken?: string
}

/** 有 id 的会话或 agent 句柄。 */
export interface PresetSubject {
  readonly id: string
}

/** `ctx.agentPresets`（0.12 的 `AgentPresetRegistry`）。 */
export interface AgentPresetRegistry {
  /** 新会话不指定预设时用的：用户选的，它不在时是 `ftai`。 */
  readonly defaultId: Promise<string>
  list(): Promise<AgentPreset[]>
  /** 名册，每个标明是不是默认的（0.12 界面经 remote `list` 读的那一份）。 */
  remoteExportList(): Promise<AgentPresetRoster>
  /** 找一个预设，不给 id 时是默认的；没有时以 `agent-preset/not-found` 拒绝。 */
  resolve(id?: string): Promise<AgentPreset>
  /**
   * 注册一个预设，返回撤销函数；也随调用方插件停用、卸载撤销。id 空或重名时以 `agent-preset/invalid` 拒绝，定义里写了 dsh 的插件行时
   * 以 `TypeError` 拒绝。
   */
  register(definition: PresetDefinition): Promise<() => Promise<void>>
  /** 给 `agent.ctx` 所在的会话定下预设（还没开始的会话；在 `agents.create` 的 `setup` 里调），不给 id 时是默认的。 */
  mount(ctx: Context, id?: string): Promise<AgentPreset>
  /** 同 {@link AgentPresetRegistry.select}：开始过一轮的以 `agent-preset/locked` 拒绝。 */
  recompose(ctx: Context, id: string): Promise<AgentPreset>
  /** 子 agent 沿用父会话的预设，宿主建子会话时已经做了；这里只给出父会话的预设。 */
  composeFrom(ctx: Context, parent: Context): Promise<string | undefined>
  /** `agent.ctx` 所在的会话此刻的预设；不是 agent 的上下文时为 undefined。 */
  composedPreset(ctx: Context): Promise<string | undefined>
  /** 会话此刻的预设：建立时的，或第一轮之前换成的；没有这个会话时为 null。 */
  presetForSession(session: PresetSubject): Promise<string | null>
  /** 第一轮之前换预设，返回换成的；开始过一轮以 `agent-preset/locked` 拒绝，没有这个预设以 `agent-preset/not-found` 拒绝。 */
  select(agent: PresetSubject, agentPreset: string): Promise<string>
}

declare module 'cordis' {
  interface Context {
    agentPresets: AgentPresetRegistry
  }
}

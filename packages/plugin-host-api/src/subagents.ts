/**
 * 子 agent 的接口（0.12 的 `ctx.subagents`）。子 agent 在宿主上，与委派工具同一条路径：深度、并发上限、权限与审批都一样。收 agent 句柄的
 * 地方这里收会话 id。形状由扩展点表生成（generated.ts）。
 * @module @ftai/plugin-host-api/subagents
 */
import type { SubagentActivationRequest, SubagentCatalogEntry, SubagentDescendantEntry, SubagentInterruptAuthority, SubagentResult, SubagentStartRequest, UserContent } from './generated.ts'

/** 同 0.12 的 `SubagentError`：`code` 是 `UNAUTHORIZED`、`ACTIVATION_LIMIT_REACHED`、`NOT_RESUMABLE` 等。 */
export class SubagentError extends Error {
  constructor(message: string, readonly code: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'SubagentError'
  }
}

/** 同 0.12 的 `SubagentDepthError`：委派深度超过上限。形状有变：没有 `attemptedDepth`、`maxDepth`，都在说明里。 */
export class SubagentDepthError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'SubagentDepthError'
  }
}

/** `ctx.subagents.startActivation` 的参数（同 0.12 的 `SubagentActivationSpec`）。 */
export interface SubagentActivationSpec extends Omit<SubagentActivationRequest, 'request'> {
  /** `parent` 是父会话的 id。 */
  readonly request: SubagentStartRequest & {
    /** 不支持：给了报 `UNSUPPORTED_CAPABILITY`。 */
    readonly outputSchema?: never
  }
  /** 只管建立之前的取消；建立之后用 `dispose`。 */
  readonly signal: AbortSignal
}

/** 一段常驻（同 0.12 的 `SubagentActivation`）。 */
export interface SubagentActivation {
  readonly childId: string
  /** 交给子 agent 的初始任务的消息 id。 */
  readonly messageId?: string
  /** 这一段的结局。子 agent 失败时兑现（`stopReason` 不是 `completed`），宿主不在了才拒绝。 */
  readonly result: Promise<SubagentResult>
  /** 停下并放开这一段常驻，它的子 agent 一并放开，结算之后兑现。只认这一段，之后续上的不受影响。调用方撤销时自动调用。 */
  dispose(): Promise<void>
}

export interface SubagentSendMessageOptions {
  /** 只管发出之前的取消。 */
  readonly signal: AbortSignal
}

/**
 * 同 0.12 的 `ctx.subagents`（`SubagentRuntime`）。形状有变：同步的方法要跨进程，都返回 Promise。
 * 宿主的提供者固定为 `spawn`、`fork`，没有 `registerProvider`、`getProvider`。
 */
export interface SubagentRuntime {
  /** 在父会话下启动子 Agent。`delivery: 'parent'` 允许结算后通知父会话，用户停止或额度受阻时只保存通知。 */
  startActivation(spec: SubagentActivationSpec): Promise<SubagentActivation>
  /** 发消息给直接的子 agent（不常驻时按描述符冷恢复），或常驻的子 agent 发给直接的父 agent。返回消息 id。 */
  sendMessage(sender: string, target: string, content: UserContent[], options: SubagentSendMessageOptions): Promise<string>
  /** 打断一个常驻的子 agent 当前的这一轮：队列留着，它的子 agent 继续跑；不常驻时什么也不做。 */
  interrupt(target: string, authority: SubagentInterruptAuthority): Promise<void>
  listChildren(parent: string, signal?: AbortSignal): Promise<SubagentCatalogEntry[]>
  listDescendants(root: string, signal?: AbortSignal): Promise<SubagentDescendantEntry[]>
  /** 等这个会话下面在进展的子孙停下，不取消它们；停着等下一次唤醒的不等。结论是有没有等过。 */
  waitForChildren(parent: string): Promise<boolean>
  /** 提供者的名字。 */
  list(): Promise<string[]>
}

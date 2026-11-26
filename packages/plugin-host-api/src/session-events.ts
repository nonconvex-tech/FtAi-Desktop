/**
 * 会话事件的类型：会话文件里的 v4 行（格式冻结，同 0.12 `dsh-session` 的 `SessionEventMap`）。`SessionEvent` 是按 `type` 区分的联合，
 * `switch (event.type)` 或 `event.type === …` 收窄之后 `event.data` 就是对应的形状。没有列形状的事件（宿主自己的记录）`data` 是
 * `unknown`，读的时候断言。插件记录同样：`plugin:*` 收窄不出形状，要类型时以模块扩充登记进 `SessionEventMap`，写 `SessionEvent<'plugin:x'>`。
 * @module @ftai/plugin-host-api/session-events
 */
import type { AgentCancelCause, JsonValue, LlmCallConfig, UserMessage } from './generated.ts'
import type { ContentBlock, LlmFailure, StreamChunk, TokenUsage } from './llm.ts'

/** 一轮为什么结束（同 0.12）。 */
export interface TurnEndReasonMap {
  completed: { readonly kind: 'completed' }
  /** 这一轮被取消。 */
  aborted: { readonly kind: 'aborted'; readonly reason: AgentCancelCause }
  /** 被 `agent/pre-step` 否决。 */
  blocked: { readonly kind: 'blocked' }
  error: { readonly kind: 'error'; readonly error: LlmFailure }
  'max-tokens': { readonly kind: 'max-tokens' }
  /** 进程崩溃时没有结束的一轮，事后补上的结尾。 */
  interrupted: { readonly kind: 'interrupted' }
  /** 分叉时源会话还没结束的一轮，只出现在分叉出来的会话里。 */
  forked: { readonly kind: 'forked' }
}

export type TurnEndReason = TurnEndReasonMap[keyof TurnEndReasonMap]

interface MessageBase {
  readonly id: string
  readonly content: readonly ContentBlock[]
  readonly source: { readonly kind: string }
}

export interface SystemMessage extends MessageBase {
  readonly role: 'system'
}

export interface AssistantMessage extends MessageBase {
  readonly role: 'assistant'
}

export interface ToolResultMessage extends MessageBase {
  readonly role: 'tool'
  readonly toolCallId: string
  readonly isError?: boolean
}

/** `assistant/message` 里压缩存放的流式输出（同 0.12 的 `AssistantStreamRecord`）。 */
export type AssistantStreamRecord =
  | { readonly type: 'text-chunks' | 'reasoning-chunks'; readonly time0: number; readonly index: number; readonly dt: readonly number[]; readonly texts: readonly string[] }
  | { readonly type: 'tool-call-chunks'; readonly time0: number; readonly index: number; readonly dt: readonly number[]; readonly id: string; readonly name?: string; readonly args: readonly string[] }
  | { readonly type: 'chunk'; readonly time: number; readonly chunk: StreamChunk }

/** 事件类型 → `data` 的形状。 */
export interface SessionEventMap {
  'turn/start': { readonly turn: number }
  'turn/end': { readonly turn: number; readonly reason: TurnEndReason }
  'step/start': { readonly turn: number; readonly step: number }
  'step/end': { readonly turn: number; readonly step: number }
  'user/message': UserMessage
  'system/message': { readonly turn: number; readonly step: number; readonly message: SystemMessage }
  /** 这一步的模型输出，落盘时才有；要边生成边读用 `agent/assistant-stream`。`stream` 宿主总是写空（内容在 `message`，0.12 用它算首字延迟）。`interrupted` 是取消时已经生成的部分。 */
  'assistant/message': { readonly turn: number; readonly step: number; readonly message: AssistantMessage; readonly stream: readonly AssistantStreamRecord[]; readonly usage?: TokenUsage; readonly interrupted?: true }
  /** 一次没有留下消息的模型调用（失败、重试、取消）。 */
  'assistant/attempt': { readonly turn: number; readonly step: number; readonly stream: readonly AssistantStreamRecord[] }
  /** `arguments` 是模型给的参数原文。 */
  'tool/call': { readonly turn: number; readonly step: number; readonly callId: string; readonly name: string; readonly arguments: string }
  'tool/result': { readonly turn: number; readonly step: number; readonly message: ToolResultMessage; readonly error?: { readonly name: string; readonly code: string; readonly reason?: string }; readonly meta?: JsonValue }
  'request/header': { readonly header: { readonly config: LlmCallConfig; readonly tools?: readonly unknown[] }; readonly reason: 'initial' | 'resume' | 'change' | 'series'; readonly startsSeries?: true }
  'request/context': { readonly provider: string; readonly model: string; readonly contextWindow?: number }
  'session/end-seed': { readonly inherited?: true }
  'developer/message': unknown
  'agent/inbox/spliced': unknown
  'approval/asked': unknown
  'approval/decided': unknown
  'approval/policy': unknown
  'command/run': unknown
  'command/done': unknown
  'compaction/start': unknown
  'compaction/summary': unknown
  'compaction/end': unknown
  'deliverables/presented': unknown
  'goal/change': unknown
  'llm/retry': unknown
  'llm/retry-started': unknown
  'model/selection': unknown
  'permission/preset': unknown
  'sandbox/mode': unknown
  'session/title': unknown
  'session/title-llm-request': unknown
  'subagent/catalog': unknown
  'subagent/descriptor': unknown
  'todo/write': unknown
  'working-directory/change': unknown
}

/** 插件记录的事件类型（`appendPluginRecord` 写的）。 */
export type PluginRecordType = `plugin:${string}`

export type SessionEventType = keyof SessionEventMap | PluginRecordType

interface SessionEventLine<Type extends SessionEventType, Data> {
  readonly type: Type
  readonly seq: number
  readonly time: number
  readonly data: Data
  readonly ignorable?: true
  /** 这条事件怎么进模型看得到的上下文；只有产生消息的事件有。 */
  readonly surfaceOp?: 'append' | { readonly op: 'replace'; readonly startSeq: number; readonly endSeq: number }
  readonly sourceEventSeqs?: readonly number[]
}

/** 会话事件：会话文件里的 v4 行。`SessionEvent<'turn/end'>` 是其中一种。 */
export type SessionEvent<Type extends SessionEventType = SessionEventType> = Type extends keyof SessionEventMap
  ? SessionEventLine<Type, SessionEventMap[Type]>
  : SessionEventLine<Type, unknown>

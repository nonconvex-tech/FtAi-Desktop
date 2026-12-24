/**
 * 会话日志的 v4 格式里界面读到的部分：Rust 宿主把事件写进会话文件（宿主侧 apps/rust-host/crates/session 的 format.rs 与
 * crates/agent），经 `session.follow` 等推给界面。格式与 0.12 的会话文件相同，新旧版本读写同一份，所以事件名与字段沿用 0.12。
 *
 * 只写界面翻译时读的事件与字段。宿主还会写别的事件（请求头、系统提示词、插件记录等），界面按 `type` 认出自己要的，
 * 其余跳过。下面「按结构读取」的几种事件，`data` 是之前版本写下的任意 JSON，读的地方逐字段校验。
 * @module
 */
import type { JsonValue } from "@/types";
import type { WORKSPACE_CHANGES_RECORD } from "@/types/host/workspace-changes";

/** 会话里的图片附件（存在宿主的附件目录里，按 id 取）。 */
export interface ImageAttachmentRef {
  attachmentId: string;
  mediaType: string;
  bytes: number;
  width: number;
  height: number;
  name?: string;
}

/** 会话里的文件附件（存盘副本带 `attachmentId`；本地原路径直引带 `path`）。 */
export type FileAttachmentRef =
  | { attachmentId: string; name: string; bytes: number; path?: undefined }
  | { path: string; name: string; bytes: number; attachmentId?: undefined };

/** 消息内容的一段。`tool-addition`、`tool-removal` 是宿主记下的工具增减，界面不显示。 */
export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "image"; attachment: ImageAttachmentRef; offloaded?: true }
  | { type: "file"; attachment: FileAttachmentRef }
  | { type: "tool-call"; id: string; name: string; arguments: string }
  | { type: "tool-addition"; toolName: string }
  | { type: "tool-removal"; toolName: string };

/** 一次模型调用的用量。 */
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
}

/** 模型流式输出的一块。界面只用文字与思考的增量，其余几种按 `type` 跳过。 */
export type StreamChunk =
  | { type: "text-delta" | "reasoning-delta"; index: number; text: string }
  | { type: "block-start"; index: number; blockType: ContentBlock["type"] }
  | { type: "tool-call-delta"; index: number; id: string; name?: string; argumentsDelta: string }
  | { type: "block-end"; index: number; block: ContentBlock }
  | { type: "usage"; usage: TokenUsage }
  | { type: "finish"; reason: { kind: string } };

/** 模型请求的失败：稳定的错误码与说明。 */
export interface LlmFailure {
  message: string;
  code: string;
  status?: number;
  provider?: string;
  providerCode?: string;
}

/**
 * 消息的来源。用户亲自发出的是 `user`（带界面给的 `rpcId`），模型的是 `model`，此外还有宿主注入的各种（`skill-invocation`、
 * `schedule`、`agent-message`、`subagent-settled` 等），各自带上自己的字段，读的地方按 `kind` 取。
 */
export interface MessageSource {
  readonly kind: string;
  readonly [field: string]: unknown;
}

/** 会话里的一条消息。 */
export interface SessionMessage {
  readonly id: string;
  readonly content: readonly ContentBlock[];
  readonly source: MessageSource;
}

/** 工具结果的消息：答复哪次调用、是否失败。 */
export interface ToolResultMessage extends SessionMessage {
  readonly toolCallId: string;
  readonly isError?: boolean;
}

/** 轮次被取消的起因：用户停止是 `user`，被拦截类的插件拒绝是 `hook`（`reason` 是拒绝的原因）。 */
export interface TurnCancelCause {
  readonly kind: string;
  readonly reason?: string;
}

/** 一轮为什么结束。 */
export type TurnEndReason =
  | { kind: "completed" | "blocked" | "max-tokens" | "interrupted" | "forked" }
  | { kind: "aborted"; reason: TurnCancelCause }
  | { kind: "error"; error: LlmFailure };

/** 一次审批的结果。 */
export type ApprovalOutcome = "allowed-once" | "rejected" | "cancelled" | "unavailable";

/** `ask_user_question` 向用户提的一个问题（工具的参数，也是宿主请界面作答时给的）。 */
export interface AskUserQuestionItem {
  /** 问题的 id，回答里原样带回。 */
  id: string;
  question: string;
  detail?: string;
  header?: string;
  options?: { label: string; description?: string }[];
  multiSelect?: boolean;
  /** 提问的用意（如提交计划待批），界面不认识时按普通问题显示。 */
  intent?: { kind: string; [field: string]: unknown };
}

/** 用户的回答：每个问题选中的选项标签与自己写的内容。 */
export interface AskUserQuestionAnswer {
  answers: { id: string; selected: string[]; custom?: string }[];
}

/** 宿主记下的 Goal 变化（`goal/change` 事件）里界面用到的部分。 */
export interface GoalChange {
  operation: "create" | "edit" | "pause" | "resume" | "complete" | "block" | "clear";
  /** 变化之后的 Goal；清除时没有。 */
  goal?: { id: string; objective: string };
  roundsStarted?: number;
}

/** 收件箱的一次变化：同数组的 splice，`target` 是插话（`next-step`）或排队（`next-turn`）的清单。 */
export interface InboxSplice {
  target: "next-step" | "next-turn";
  start: number;
  removedCount?: number;
  inserted: readonly Pick<SessionMessage, "source" | "content">[];
  /** 移走的是删掉或清空的；没有时是交给了这一轮。 */
  outcome?: "canceled";
}

/** 界面读到的事件：键是事件的 `type`，值是它的 `data`。 */
export interface SessionEventMap {
  "turn/start": { turn: number };
  "turn/end": { turn: number; reason: TurnEndReason };
  "agent/inbox/spliced": InboxSplice;
  "step/start": { turn: number; step: number };
  "step/end": { turn: number; step: number };
  /** 进入模型可见历史的用户角色消息：用户亲自发出的，或宿主注入的（`source` 区分）。 */
  "user/message": SessionMessage;
  /**
   * 一步落盘的模型输出；被取消的一步只有已经给出的部分，带 `interrupted`。`message.source` 是 `{ kind: "model", provider, model }`。
   * 0.12 写的还带整段流式记录（`stream`），有的版本用量只记在里面。
   */
  "assistant/message": {
    turn: number;
    step: number;
    message: SessionMessage;
    usage?: TokenUsage;
    interrupted?: true;
    stream?: readonly { type: string; chunk?: StreamChunk }[];
  };
  "tool/call": { turn: number; step: number; callId: string; name: string; arguments: string };
  /** 工具结果；`meta` 是工具自己写下的展示数据，格式归工具所有。 */
  "tool/result": {
    turn: number;
    step: number;
    message: ToolResultMessage;
    error?: { name: string; code: string; reason?: string };
    meta?: JsonValue;
  };
  /** 分叉出的会话里，继承来的前缀到这里为止。 */
  "session/end-seed": { inherited?: true };
  /** 上下文压缩的开始与结束；`turn` 为 null 是两轮之间手动发起的。 */
  "compaction/start": { compactionId: string; sourceCommandId?: string; turn: number | null };
  "compaction/end": { compactionId: string; sourceCommandId?: string; turn: number | null; error?: string; errorCode?: string; status?: number };
  /** 压缩的摘要请求：用的模型与用量（摘要正文等界面不读）。 */
  "compaction/summary": { compactionId: string; provider?: string; model?: string; usage?: TokenUsage };
  /** 模型请求失败后安排了一次重试；`always` 是不限次数地重试，没有上限。 */
  "llm/retry": { retryId: string; turn: number; step: number; provider: string; retry: number; delayMs: number; failure: LlmFailure }
    & ({ mode: "normal"; maxRetries: number } | { mode: "always" });
  /** 斜杠命令开始执行与执行完，按 `commandId` 配对。 */
  "command/run": { commandId: string; name: string; args?: string; source: string };
  "command/done": { commandId: string; kind: "success" | "error"; text?: string; sourceEventSeq?: number; errorCode?: string; status?: number };
  /** 一次审批提问与它的结果，按 `id` 配对。 */
  "approval/asked": { id: string; toolName: string; callId?: string; reason?: string };
  "approval/decided": { id: string; outcome: ApprovalOutcome };
  "goal/change": GoalChange;
  /** 父会话里建出一个子 agent。 */
  "subagent/catalog": { childId?: unknown; label?: unknown };
  /** 子会话开头的描述符；界面只看它的位置。 */
  "subagent/descriptor": unknown;
  /** 插件工具给的卡片视图，写在 tool/call 之后、tool/result 之前；格式归写它的工具所有。 */
  "plugin:tool-view/call": { callId?: unknown; view?: unknown };
  "plugin:tool-view/result": { callId?: unknown; view?: unknown };
  /** 一轮的产出（见 turn-outputs.ts）：改动记录、行情卡片快照、`present` 交付的文件。 */
  [WORKSPACE_CHANGES_RECORD]: unknown;
  "plugin:ftai/stock-card": unknown;
  "deliverables/presented": unknown;
}

export type SessionEventType = keyof SessionEventMap;

/** 会话日志里的一个事件，按 `type` 区分 `data`。 */
export type SessionEvent<T extends SessionEventType = SessionEventType> = {
  [K in T]: {
    type: K;
    /** 会话内连续递增的序号。 */
    seq: number;
    /** Unix 毫秒。 */
    time: number;
    data: SessionEventMap[K];
    /**
     * 这条事件怎么进模型看得到的上下文：普通消息与工具结果是 `append`；`replace` 换掉已有的一段
     * （压缩检查点、溢出裁剪），不代表新的工具执行结果。
     */
    surfaceOp?: "append" | { op: "replace"; startSeq: number; endSeq: number };
    /** 读不懂时可以跳过的事件（插件自定义的记录）。 */
    ignorable?: true;
  };
}[T];

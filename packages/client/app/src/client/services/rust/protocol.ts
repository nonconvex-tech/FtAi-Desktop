/**
 * Rust 宿主协议里会话与对话组用到的方法与载荷（宿主侧 apps/rust-host/crates/agent 的 remote.rs）。
 * 会话事件就是会话文件里的 v4 记录（session-events.ts），由 chat-events.ts、chat-history.ts 翻译。手写，宿主协议的类型生成在 R0 报告里定。
 */
import type { ApprovalOutcome as DecidedOutcome, AskUserQuestionItem, SessionEvent } from "./session-events";
import type { ModelCatalogView } from "@/services/provider.service";
import type { HostSession } from "@/services/session.service";

/**
 * 目录里的一个会话：`HostSession` 的会话部分，加上分叉出它的会话（没有时为 null）与是否还没开始过一轮。项目、归档与
 * 置顶不在宿主的目录里，由界面按工作区登记合成。
 */
export interface CatalogSession extends Omit<HostSession, "projectId" | "archived" | "pinned" | "readState"> {
  parentSessionId: string | null;
  blank: boolean;
  /** 最近一轮的结束（时间与 `turn/end` 的原因）；没结束过一轮时为 null，不带这一列的旧版宿主没有。 */
  lastTurnEnd?: { at: number; reason: string } | null;
}

/** `catalog.watch` 的每条推送：会话目录的全量快照，以及宿主上活着的顶层会话的运行状态。 */
export interface CatalogSnapshot {
  sessions: CatalogSession[];
  runs: SessionRun[];
}

/** 一个工作区（界面的项目）。 */
export interface WorkspaceView {
  workspaceId: string;
  path: string;
  title: string;
  sessionIds: string[];
  createdAt: string;
  updatedAt: string;
}

/** `workspace.watch` 的每条推送：按显示顺序的工作区，以及归档集与置顶集（workspace 插件的 `RegistrySnapshot`）。 */
export interface WorkspaceSnapshot {
  workspaces: WorkspaceView[];
  archivedSessionIds: string[];
  pinnedSessionIds: string[];
  /** 开始记已读的时间：没有已读记录的会话按读到这一刻算。不记已读的旧版宿主没有这两项。 */
  readSince?: number;
  /** 读过或标过的会话的已读状态。 */
  readStates?: Record<string, { readAt: number; markedUnread?: boolean }>;
}

/** 一个活着的会话：是否在运行、最后一个 `turn/start` 的 seq（没有时 -1）。 */
export interface SessionRun {
  sessionId: string;
  running: boolean;
  turnStartSeq: number;
}

/** 一段流式输出的增量（`assistant/live-chunk`）：落盘的 `assistant/message` 与它同一轮、同一步。 */
export interface LiveChunk {
  attemptId: string;
  turn: number;
  step: number;
  time: number;
  chunk: { type: "text-delta" | "reasoning-delta"; index: number; text: string };
}

/**
 * `session.follow` 的推送：先补齐 `afterSeq` 之后已落盘的事件，再给一次运行状态，之后跟随新的事件、增量与状态变化。
 */
export type FollowItem =
  | { type: "event"; event: SessionEvent }
  | ({ type: "chunk" } & LiveChunk)
  | { type: "status"; running: boolean }
  | { type: "error"; code: string; message: string };

/** `interactions.watch` 的推送：宿主请用户审批一次工具调用、回答模型的提问，或撤回（轮次取消、已在别处答复）。 */
export type InteractionItem =
  | { type: "approval"; id: string; sessionId: string; toolName: string; callId?: string; arguments?: string; reason?: string; displayReason?: Record<string, string>; suggestedBy?: string; explicitUserConsent?: boolean }
  | { type: "question"; id: string; sessionId: string; callId: string; questions: AskUserQuestionItem[]; standalone?: boolean }
  | { type: "resolved"; id: string };

/** 用户能给出的审批结论：事件里的结论去掉宿主自己给出的 `unavailable`。 */
export type ApprovalOutcome = Exclude<DecidedOutcome, "unavailable">;

/** `goals.get`、`goals.watch` 给出的会话 Goal（宿主侧 crates/agent 的 goal）。 */
export interface GoalView {
  id: string;
  revision: number;
  objective: string;
  phase: "active" | "paused" | "blocked" | "complete";
  /** 只在 `blocked` 时有：稳定的分类与给人看的说明。 */
  blockedReason?: { code: string; message: string };
  /** 总轮数上限。 */
  maxGoalRounds: number;
  /** 已经开始的轮数。 */
  roundsStarted: number;
  createdAt: number;
  updatedAt: number;
  /** 这个宿主进程里是否会自动续跑（不落盘）。 */
  activation: "armed" | "disarmed";
}

/** 待办清单的一项：`todo_write` 的参数与 `session.todos` 的推送。 */
export interface TodoItem {
  content: string;
  status: "pending" | "in_progress" | "completed";
}

/** `session.attachment`：会话引用过的一张图片。 */
export interface ImageAttachment {
  attachment: { attachmentId: string; mediaType: string; width: number; height: number; bytes: number; name?: string };
  data: string;
}

/**
 * 跟在文本之后的一个附件（sessions 插件的 `ftaiSessions.stageAttachments` 给出）：文件是宿主上传后给的这个会话的收据，
 * 只能用一次；图片是 base64 的原始字节。
 */
export type PromptAttachment = { type: "file"; receiptId: string } | { type: "image"; mediaType: string; data: string; name?: string };

/** `session.prompt` 的参数：一次发送，发送前要对齐的会话设置随之给出。运行中追加的 Batch 设置随消息排队。 */
export interface PromptRequest {
  sessionId: string;
  requestId: string;
  /** 代发时标记为 true，尤其是没有 setup 的插话与排队，宿主不可借用当前轮的订阅。 */
  delegated?: boolean;
  texts: string[];
  attachments?: PromptAttachment[];
  setup?: {
    cwd?: string;
    permissionPreset: string;
    provider: string;
    model: string;
    reasoningEffort?: string;
    serviceTier?: string;
    batchDeadlineMinutes?: number;
  };
  batchOptions?: {
    serviceTier?: string;
    batchDeadlineMinutes?: number;
  };
  /** 排队（默认，当前这一轮之后单独成一轮）或插话（当前这一轮的下一步交给模型）。 */
  mode?: "queue" | "steer";
  /** 界面的时区（IANA 名或 `UTC`）。 */
  clientTimeZone?: string;
}

/**
 * `session.selectModel` 的参数：会话之后的请求用这个模型，宿主同时存为新会话的默认模型。模型或路由不可用、子 agent 的会话
 * 报 `session/setting-rejected`，什么都不记。
 */
export interface SelectModelParams {
  sessionId: string;
  provider: string;
  model: string;
  reasoningEffort?: string;
}

/** `session.setPermissionPreset` 的参数：权限预设名（`permission-presets.ts`）。预设不认得、子 agent 的会话同样被拒。 */
export interface PermissionPresetParams {
  sessionId: string;
  preset: string;
}

/** 宿主队列里的一条用户输入（会话文件里的 `user/message` 记录）。 */
export type InboxMessage = SessionEvent<"user/message">["data"];

/** `session.queue` 的推送：会话的待处理输入（inbox 投影）与宿主是否在运行。 */
export interface QueueView {
  running: boolean;
  inbox: { "next-turn": InboxMessage[]; "next-step": InboxMessage[] };
}

export type { ModelCatalogView };

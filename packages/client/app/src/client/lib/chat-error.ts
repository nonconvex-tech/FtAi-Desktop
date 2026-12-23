/**
 * 对话里的一次失败。只放数据，标题与说明在渲染时按当前语言取（见 ErrorCard），切换语言后随之更新。
 *
 * - `failure`：会话日志里的失败（宿主的 LlmFailure）。宿主已经按 HTTP 状态与服务商的类别字段分好类，界面只按错误码
 *   决定显示哪一类，不再看状态码或原文；原文是服务商给的说明，只在技术详情里显示。
 * - `compaction`：压缩失败。模型请求沿用上面的分类；无可用摘要另有错误码。旧记录可能只有原文，不从原文猜原因。
 * - `known`：界面知道含义的错误，带文案键与插值参数；`title` 是标题的文案键，不给时用通用的「回复未能完成」；
 *   `code` 是行为判断用的稳定标识（如 [`DEVICE_NOT_CONNECTED`]），不随文案键变动。
 * - `unexpected`：其他失败（宿主协议的错误、命令失败等），原文只在技术详情里显示。
 */
export type ChatErrorInfo =
  | { type: "failure"; code: string; message: string; status?: number; provider?: string; providerCode?: string }
  | { type: "compaction"; code?: string; message: string; status?: number }
  | { type: "known"; key: string; params?: Readonly<Record<string, string | number>>; title?: string; code?: string }
  | { type: "unexpected"; message: string; code?: string };

export interface ChatRetryState {
  status: "retrying" | "recovered" | "failed";
  attempt?: number;
  maxAttempts?: number;
  error: ChatErrorInfo;
  startedAt: number;
  updatedAt: number;
  endedAt?: number;
}

/** 界面上的一类失败：同一类共用标题与说明（`chat.error.title.*`、`chat.error.message.*`）。 */
export type ChatErrorCopy =
  | "connection"
  | "timeout"
  | "overloaded"
  | "authentication"
  | "quotaExhausted"
  | "contextWindow"
  | "safety"
  | "request"
  | "provider"
  | "server"
  | "modelUnavailable"
  | "diskFull"
  | "pathNotFound"
  | "permissionDenied"
  | "unknown";

/**
 * 错误码对应的一类。宿主的错误码见 ftai-llm 的 `ErrorCode`；INVALID_CREDENTIAL、ACCOUNT_QUOTA、STREAM_CLOSED 是沿用 0.12
 * 写法的路由适配器给的；NO_ADAPTER、UNKNOWN_MODEL 是宿主的模型目录里没有这个模型。不在表里的（附件、消息投影、插件自定义的码、
 * 钩子失败的 UNKNOWN 等）按 `unknown` 显示，错误码在技术详情里。
 */
const FAILURE_COPY: Readonly<Record<string, ChatErrorCopy>> = {
  AUTH: "authentication",
  MISSING_CREDENTIAL: "authentication",
  INVALID_CREDENTIAL: "authentication",
  QUOTA: "quotaExhausted",
  ACCOUNT_QUOTA: "quotaExhausted",
  RATE_LIMIT: "overloaded",
  TIMEOUT: "timeout",
  TRANSPORT: "connection",
  STREAM_CLOSED: "connection",
  INVALID_REQUEST: "request",
  UNSUPPORTED: "request",
  CONTEXT_WINDOW_EXCEEDED: "contextWindow",
  REFUSED: "safety",
  EMPTY_RESPONSE: "provider",
  SERVER: "server",
  MODEL_UNAVAILABLE: "modelUnavailable",
  NO_ADAPTER: "modelUnavailable",
  UNKNOWN_MODEL: "modelUnavailable",
  DISK_FULL: "diskFull",
  PATH_NOT_FOUND: "pathNotFound",
  PERMISSION_DENIED: "permissionDenied",
};

/** 会话日志里的失败。 */
export function failureError(failure: Omit<Extract<ChatErrorInfo, { type: "failure" }>, "type">): ChatErrorInfo {
  return {
    type: "failure",
    code: failure.code,
    message: failure.message,
    ...(failure.status === undefined ? {} : { status: failure.status }),
    ...(failure.provider ? { provider: failure.provider } : {}),
    ...(failure.providerCode ? { providerCode: failure.providerCode } : {}),
  };
}

/** 远程会话的设备没连上、消息没发出去（services/rust/send-errors.ts 给的）：发送层据此把内容放回输入框。 */
export const DEVICE_NOT_CONNECTED = "device-not-connected";

export function isDeviceNotConnected(error: ChatErrorInfo | null | undefined): boolean {
  return error?.type === "known" && error.code === DEVICE_NOT_CONNECTED;
}

const MESSAGE_BLOCKED = "message-blocked";

/** 用户的消息被插件拦下，没有写进对话，也没有交给模型：发送层据此把内容放回输入框。 */
export function messageBlocked(): ChatErrorInfo {
  return { type: "known", key: "chat.error.message.messageBlocked", code: MESSAGE_BLOCKED, title: "chat.error.title.messageBlocked" };
}

export function isMessageBlocked(error: ChatErrorInfo | null | undefined): boolean {
  return error?.type === "known" && error.code === MESSAGE_BLOCKED;
}

/** 界面知道含义的错误。 */
export function knownError(key: string, params?: Readonly<Record<string, string | number>>): ChatErrorInfo {
  return { type: "known", key, ...(params === undefined ? {} : { params }) };
}

/** 带着失败数据的错误：服务层抛出，上层用 [`chatErrorOf`] 原样取回，不经文字转一道。 */
export class ChatError extends Error {
  constructor(readonly info: ChatErrorInfo) {
    super(info.type === "known" ? info.key : info.message);
    this.name = "ChatError";
  }
}

/** 抛出的任意错误换成失败数据：ChatError 取回它带的；其余是说不清来源的失败，Error（宿主协议的错误带 `code`）或文字。 */
export function chatErrorOf(error: unknown): ChatErrorInfo {
  if (error instanceof ChatError) return error.info;
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return { type: "unexpected", message: error.message, ...(typeof code === "string" ? { code } : {}) };
  }
  return { type: "unexpected", message: typeof error === "string" ? error : String(error) };
}

export function chatErrorCopy(error: ChatErrorInfo): ChatErrorCopy {
  if (error.type !== "failure" && error.type !== "compaction") return "unknown";
  return error.code && Object.prototype.hasOwnProperty.call(FAILURE_COPY, error.code) ? FAILURE_COPY[error.code] : "unknown";
}

export function chatErrorTitleKey(error: ChatErrorInfo): string {
  if (error.type === "known" && error.title !== undefined) return error.title;
  const copy = chatErrorCopy(error);
  if (error.type === "compaction") {
    if (error.code === "COMPACTION_SUMMARY") return "chat.compaction.noSummary";
    if (copy === "timeout") return "chat.compaction.timeout";
    if (copy === "unknown") return error.code ? "chat.compaction.requestFailed" : "chat.tool.compactFailed";
  }
  return `chat.error.title.${copy}`;
}

/** 说明的文案键与参数。 */
export function chatErrorMessage(error: ChatErrorInfo): { key: string; params?: Readonly<Record<string, string | number>> } {
  if (error.type === "known") return error;
  const copy = chatErrorCopy(error);
  if (error.type === "compaction") {
    // 无错误码时也可能是写入失败，不能承诺历史未变；压缩本身超出窗口时也不再建议继续压缩。
    if (!error.code) return { key: "chat.compaction.checkHistory" };
    if (copy === "contextWindow") return { key: "chat.compaction.contextWindow" };
    if (copy === "timeout" || copy === "unknown") return { key: "chat.compaction.retry" };
  }
  return { key: `chat.error.message.${copy}` };
}

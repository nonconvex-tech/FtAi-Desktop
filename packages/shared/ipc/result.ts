/**
 * IPC 结果信封与错误载荷。
 *
 * 主进程的每个 handler 都经 `handle` 包成 `Result`：成功是 `{ ok: true, data }`，失败是
 * `{ ok: false, error: IpcErrorPayload }`。异常不穿过 IPC，渲染进程也就不必解析 Electron
 * 包装过的错误字符串；UI 只按稳定的 `code` 做国际化映射。
 */

export interface IpcErrorPayload<C extends string = string, P = Record<string, unknown>> {
  /** 稳定错误码（如 "git_not_repository"），渲染进程据此映射文案。 */
  code: C;
  /** 调试信息，仅供日志，禁止直接展示给用户。 */
  message?: string;
  /** 国际化插值参数。 */
  params?: P;
  /** 结构化详情（冲突文件列表、原始状态等）。 */
  details?: unknown;
}

export type Result<T, E = IpcErrorPayload> =
  | { ok: true; data: T }
  | { ok: false; error: E };

export type IpcResult<T, E = IpcErrorPayload> = Result<T, E>;

export function ok<T>(data: T): { ok: true; data: T } {
  return { ok: true, data };
}

export function err<E>(error: E): { ok: false; error: E } {
  return { ok: false, error };
}

export function isResult<T = unknown, E = unknown>(value: unknown): value is Result<T, E> {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (candidate.ok === true && "data" in candidate) || (candidate.ok === false && "error" in candidate);
}

/**
 * 预期内的业务失败。主进程 handler 抛它表示「按错误码告知调用方」，`handle` 不当作异常记录；
 * 渲染进程的 `call` 也以它抛出，调用方可用 `instanceof IpcError` 或 `error.code` 分支。
 */
export class IpcError<C extends string = string, P = Record<string, unknown>> extends Error {
  readonly code: C;
  readonly params?: P;
  readonly details?: unknown;
  /** 底层抛的错误，只在本进程里用，不随载荷过 IPC。 */
  readonly cause?: unknown;

  constructor(code: C, options?: { message?: string; params?: P; details?: unknown; cause?: unknown }) {
    super(options?.message || code);
    this.name = "IpcError";
    this.code = code;
    this.params = options?.params;
    this.details = options?.details;
    this.cause = options?.cause;
  }

  static fromPayload<C extends string, P>(payload: IpcErrorPayload<C, P>): IpcError<C, P> {
    return new IpcError(payload.code, payload);
  }

  toPayload(): IpcErrorPayload<C, P> {
    return { code: this.code, message: this.message, params: this.params, details: this.details };
  }
}

/** 解包 Result：成功返回 data，失败以 IpcError 抛出。 */
export function unwrapResult<T>(result: Result<T, IpcErrorPayload>): T {
  if (result.ok) return result.data;
  throw IpcError.fromPayload(result.error);
}

const IDENTIFIER_CODE = /^[a-zA-Z0-9_-]+$/;
const ELECTRON_INVOKE_PREFIX = /^(?:Error:\s*)?Error invoking remote method '[^']+':\s*(.*)$/s;

/**
 * 把任意异常规整为 IpcErrorPayload。
 *
 * 历史上主进程用三种方式表达错误码，这里按序兼容：
 * 1. IpcError 或 `{ code }` 形状的普通对象，直接取其字段；
 * 2. 消息本身是 JSON（`{"code": ...}`）；
 * 3. `code:detail` 前缀（如 `provider_name_duplicate:my-model`），code 必须是纯标识符，
 *    冒号前含空格的普通句子不会被误切成错误码。
 * Error 实例上的 `.code`（如 Node 的 ENOENT）不直接采用：迁移前它们经 Electron 序列化后
 * 只剩消息文本，按消息解析才能保持错误码不变。
 */
export function normalizeIpcError(error: unknown): IpcErrorPayload {
  if (error instanceof IpcError) return error.toPayload();
  if (error && typeof error === "object" && !(error instanceof Error)) {
    const obj = error as Record<string, unknown>;
    if (typeof obj.code === "string") {
      return {
        code: obj.code,
        message: typeof obj.message === "string" ? obj.message : undefined,
        params: obj.params && typeof obj.params === "object" ? (obj.params as Record<string, unknown>) : undefined,
        details: obj.details,
      };
    }
  }

  let message = error instanceof Error ? error.message : String(error);
  // 渲染进程侧仍可能收到 Electron 的传输层错误（如通道未注册），先剥掉它的包装前缀。
  for (let match = ELECTRON_INVOKE_PREFIX.exec(message); match; match = ELECTRON_INVOKE_PREFIX.exec(message)) {
    message = match[1].trim();
  }
  while (message.startsWith("Error: ")) message = message.slice(7).trim();

  if (message.startsWith("{") && message.endsWith("}")) {
    try {
      const parsed = JSON.parse(message);
      if (parsed && typeof parsed === "object") {
        return {
          code: String(parsed.code || "unknown_error"),
          message: typeof parsed.message === "string" ? parsed.message : undefined,
          params: parsed.params && typeof parsed.params === "object" ? parsed.params : undefined,
          details: parsed.details !== undefined ? parsed.details : parsed,
        };
      }
    } catch {
      // 不是 JSON，继续按前缀解析。
    }
  }

  const colonIndex = message.indexOf(":");
  if (colonIndex > 0) {
    const code = message.slice(0, colonIndex).trim();
    const detail = message.slice(colonIndex + 1).trim();
    if (IDENTIFIER_CODE.test(code)) {
      let details: unknown = detail;
      if (detail.startsWith("[") || detail.startsWith("{")) {
        try {
          details = JSON.parse(detail);
        } catch {
          // 保留原始字符串。
        }
      }
      return { code, message: detail || message, details };
    }
  }

  return { code: message || "unknown_error", message };
}

import {
  EXTERNAL_BROWSER_BUSINESS_ERROR, EXTERNAL_BROWSER_REQUEST_TIMEOUT_MS,
  ExternalBrowserError, isRecord, type ExternalBrowserErrorCode, type RpcMethods, type RpcNotifications,
} from "./protocol";

type Pending = { resolve: (result: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };
type ResponseTransformer = (message: Record<string, unknown>, requestMethod: string) => unknown;
/**
 * 请求超时时报给调用方的错误码。不给（缺省）表示「超时即失联」：报 browser_disconnected 并调用 onTimeout 断开。
 * 给了表示超时只是这一条请求的失败：报给定的码，不断开、不牵连别的在途请求。
 */
type TimeoutCode = (method: string) => ExternalBrowserErrorCode;

/** 双向请求使用独立 ID 空间；断开和超时必须回收等待者，不能把 UI 留在 loading。 */
export class ExternalBrowserRpc {
  private nextId = 0;
  private closed = false;
  private readonly pending = new Map<string, Pending>();

  constructor(
    private readonly send: (message: unknown) => void,
    private readonly namespace: "app" | "ext",
    private readonly methods: RpcMethods,
    private readonly timeoutMs = EXTERNAL_BROWSER_REQUEST_TIMEOUT_MS,
    private readonly onTimeout: () => void = () => {},
    private readonly notifications: RpcNotifications = {},
    private readonly transformResponse: ResponseTransformer = (message) => message,
    private readonly timeoutCode?: TimeoutCode,
  ) {}

  notify(method: string, params?: unknown): void {
    if (this.closed) throw new ExternalBrowserError("browser_disconnected");
    this.send({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) });
  }

  request(method: string, params?: unknown, timeoutMs = this.timeoutMs): Promise<unknown> {
    if (this.closed) return Promise.reject(new ExternalBrowserError("browser_disconnected"));
    const id = `${this.namespace}-${++this.nextId}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        if (this.timeoutCode) {
          // 只是这一条请求等不到：迟到的回应按 ID 找不到等待者，自然丢弃，不会串给后面的请求
          reject(new ExternalBrowserError(this.timeoutCode(method)));
          return;
        }
        reject(new ExternalBrowserError("browser_disconnected"));
        this.onTimeout();
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.send({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
      } catch {
        this.close();
      }
    });
  }

  async receive(message: unknown): Promise<void> {
    if (this.closed) return;
    if (!isRecord(message) || message.jsonrpc !== "2.0") {
      this.sendError(null, -32600, "invalid_request");
      return;
    }
    const id = message.id;
    if (typeof message.method === "string") {
      // 通知只进独立的通知表；未知或处理失败都不产生 RPC 响应，不能误调用请求方法。
      if (id === undefined) {
        const handler = Object.prototype.hasOwnProperty.call(this.notifications, message.method)
          ? this.notifications[message.method] : undefined;
        try { await handler?.(message.params); } catch { /* 通知没有响应通道。 */ }
        return;
      }
      const remotePrefix = this.namespace === "app" ? "ext" : "app";
      if (typeof id !== "string" || !new RegExp(`^${remotePrefix}-[1-9]\\d*$`).test(id)) {
        this.sendError(null, -32600, "invalid_request");
        return;
      }
      const handler = Object.prototype.hasOwnProperty.call(this.methods, message.method) ? this.methods[message.method] : undefined;
      if (!handler) { this.sendError(id, -32601, "method_not_found"); return; }
      try {
        const result = await handler(message.params);
        if (!this.closed) {
          this.send(this.transformResponse({ jsonrpc: "2.0", id, result }, message.method));
        }
      } catch (error) {
        if (error instanceof ExternalBrowserError) {
          this.sendError(id, EXTERNAL_BROWSER_BUSINESS_ERROR, error.code, { code: error.code, ...error.params });
        } else {
          this.sendError(id, -32603, "internal_error");
        }
      }
      return;
    }
    if (typeof id !== "string") return;
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id); clearTimeout(pending.timer);
    if (isRecord(message.error)) {
      const data = message.error.data;
      const codes: ExternalBrowserErrorCode[] = ["protocol_version_mismatch", "extension_channel_mismatch", "tab_not_found", "browser_disconnected", "invalid_params",
        "page_not_readable", "site_access_denied", "tab_discarded", "page_navigated", "read_timeout", "page_too_large", "tab_not_in_group", "no_history",
        "debugger_cancelled", "debugger_attach_failed", "dialog_pending", "command_not_allowed", "command_timeout", "command_failed",
        "turn_stopped"];
      const code = isRecord(data) && codes.includes(data.code as ExternalBrowserErrorCode)
        ? data.code as ExternalBrowserErrorCode : "invalid_params";
      pending.reject(new ExternalBrowserError(code, isRecord(data) ? data : {}));
    } else if ("result" in message) pending.resolve(message.result);
    else pending.reject(new ExternalBrowserError("invalid_params"));
  }

  sendError(id: string | null, code: number, message: string, data?: unknown): void {
    if (!this.closed) this.send({ jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new ExternalBrowserError("browser_disconnected"));
    }
    this.pending.clear();
  }
}

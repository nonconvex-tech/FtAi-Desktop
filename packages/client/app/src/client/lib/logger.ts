import {
  loggerIpc,
  type FrontendLogEntry,
  type FrontendLogLevel,
  type FrontendLogSource,
} from "@shared/ipc/logger";
import { call, hasDesktopBridge } from "@/lib/ipc";

export type { FrontendLogEntry, FrontendLogLevel, FrontendLogSource } from "@shared/ipc/logger";

export type ExceptionSource = Extract<
  FrontendLogSource,
  "logger" | "console" | "vue" | "windowError" | "unhandledRejection"
>;

export type ExceptionReporter = (
  source: ExceptionSource,
  error: unknown,
  context: string,
) => void;

let exceptionReporter: ExceptionReporter | undefined;

interface FrontendLoggingOptions {
  transport?: (entries: FrontendLogEntry[]) => Promise<void>;
  isTauriRuntime?: () => boolean;
  now?: () => number;
  console?: Console;
  queueLimit?: number;
  batchSize?: number;
  flushDelayMs?: number;
  messageLimit?: number;
}

// 前端先限制内存和 IPC 负载，主进程入口仍会执行独立的批次与字节数校验。
const DEFAULT_QUEUE_LIMIT = 500;
const DEFAULT_BATCH_SIZE = 50;
const DEFAULT_FLUSH_DELAY_MS = 100;
const DEFAULT_MESSAGE_LIMIT = 16 * 1024;

// 任意 console 参数都可能来自第三方库，因此序列化过程必须有明确的遍历边界。
const MAX_SERIALIZATION_DEPTH = 5;
const MAX_SERIALIZED_PROPERTIES = 50;
const MAX_VALUE_STRING_LENGTH = 4 * 1024;
const DUPLICATE_ERROR_WINDOW_MS = 1_000;
const TRUNCATION_SUFFIX = "…";

const CONSOLE_LEVELS = {
  log: "info",
  debug: "debug",
  info: "info",
  warn: "warn",
  error: "error",
} as const satisfies Record<string, FrontendLogLevel>;

type ForwardedConsoleMethod = keyof typeof CONSOLE_LEVELS;
type OriginalConsole = Record<ForwardedConsoleMethod, (...args: unknown[]) => void>;

async function sendToTauri(entries: FrontendLogEntry[]): Promise<void> {
  await call(loggerIpc.appendFrontendLogs, { entries });
}

function truncateString(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  if (maxLength <= TRUNCATION_SUFFIX.length) return TRUNCATION_SUFFIX.slice(0, maxLength);

  let end = maxLength - TRUNCATION_SUFFIX.length;
  const finalCodeUnit = value.charCodeAt(end - 1);
  // 不在 UTF-16 代理对中间截断 emoji 等补充平面字符。
  if (finalCodeUnit >= 0xd800 && finalCodeUnit <= 0xdbff) end -= 1;
  return `${value.slice(0, end)}${TRUNCATION_SUFFIX}`;
}

function safeString(value: unknown): string {
  try {
    return String(value);
  } catch {
    return "[Unserializable]";
  }
}

/**
 * 从 error 级日志参数里挑出最值得上报的异常：优先直接传入的 Error，
 * 其次是上下文对象第一层里的 Error（`logger.error("...", { requestId, error })` 是仓库里最常见的写法）。
 * 都没有时回退到整条序列化文本，让纯字符串的 error 日志也能进 Sentry 而不是静默。
 */
function pickReportableError(args: readonly unknown[]): unknown {
  for (const argument of args) {
    if (argument instanceof Error) return argument;
  }
  for (const argument of args) {
    if (argument === null || typeof argument !== "object" || Array.isArray(argument)) continue;
    for (const value of Object.values(argument as Record<string, unknown>)) {
      if (value instanceof Error) return value;
    }
  }
  return serializeLogArguments(args, 512);
}

function normalizeValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (typeof value === "string") return truncateString(value, MAX_VALUE_STRING_LENGTH);
  if (
    value === null ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (typeof value === "undefined") return "[undefined]";
  if (typeof value === "bigint") return `${value}n`;
  if (typeof value === "symbol") return safeString(value);
  if (typeof value === "function") return `[Function ${value.name || "anonymous"}]`;
  if (typeof value !== "object") return safeString(value);

  // seen 表示当前递归路径，而不是所有访问过的对象；这样重复引用不会被误报为循环引用。
  if (seen.has(value)) return "[Circular]";
  if (depth >= MAX_SERIALIZATION_DEPTH) return `[${value.constructor?.name || "Object"}]`;
  seen.add(value);

  try {
    if (value instanceof Error) {
      return {
        name: value.name,
        message: truncateString(value.message, MAX_VALUE_STRING_LENGTH),
        stack: value.stack ? truncateString(value.stack, MAX_VALUE_STRING_LENGTH) : undefined,
        cause:
          "cause" in value && value.cause !== undefined
            ? normalizeValue(value.cause, depth + 1, seen)
            : undefined,
      };
    }

    if (value instanceof Date) {
      try {
        return value.toISOString();
      } catch {
        return safeString(value);
      }
    }
    if (value instanceof URL) return value.toString();
    if (typeof Element !== "undefined" && value instanceof Element) {
      const id = value.id ? `#${value.id}` : "";
      const classes = Array.from(value.classList)
        .slice(0, 5)
        .map((className) => `.${className}`)
        .join("");
      return `<${value.tagName.toLowerCase()}${id}${classes}>`;
    }

    if (Array.isArray(value)) {
      const items = value
        .slice(0, MAX_SERIALIZED_PROPERTIES)
        .map((item) => normalizeValue(item, depth + 1, seen));
      if (value.length > MAX_SERIALIZED_PROPERTIES) {
        items.push(`[${value.length - MAX_SERIALIZED_PROPERTIES} more items]`);
      }
      return items;
    }

    let keys: string[];
    try {
      keys = Object.keys(value);
    } catch {
      return "[Unserializable Object]";
    }

    const normalized: Record<string, unknown> = {};
    for (const key of keys.slice(0, MAX_SERIALIZED_PROPERTIES)) {
      try {
        normalized[key] = normalizeValue(
          (value as Record<string, unknown>)[key],
          depth + 1,
          seen,
        );
      } catch (error) {
        normalized[key] = `[Property access failed: ${safeString(error)}]`;
      }
    }
    if (keys.length > MAX_SERIALIZED_PROPERTIES) {
      normalized["[truncated]"] = `${keys.length - MAX_SERIALIZED_PROPERTIES} more properties`;
    }
    return normalized;
  } finally {
    // 离开当前分支时移除对象，仅保留祖先节点用于真正的环检测。
    seen.delete(value);
  }
}

function formatArgument(value: unknown, seen: WeakSet<object>): string {
  if (typeof value === "string") return truncateString(value, MAX_VALUE_STRING_LENGTH);
  let normalized: unknown;
  try {
    normalized = normalizeValue(value, 0, seen);
  } catch {
    return "[Unserializable]";
  }
  if (typeof normalized === "string") return normalized;
  try {
    return JSON.stringify(normalized);
  } catch {
    return safeString(normalized);
  }
}

export function serializeLogArguments(
  args: readonly unknown[],
  maxLength = DEFAULT_MESSAGE_LIMIT,
): string {
  const seen = new WeakSet<object>();
  const message = args.map((argument) => formatArgument(argument, seen)).join(" ");
  return truncateString(message, maxLength);
}

export class FrontendLoggerBridge {
  private readonly transport: (entries: FrontendLogEntry[]) => Promise<void>;
  private readonly hasTauriRuntime: () => boolean;
  private readonly now: () => number;
  private readonly originalConsole: OriginalConsole;
  private readonly queueLimit: number;
  private readonly batchSize: number;
  private readonly flushDelayMs: number;
  private readonly messageLimit: number;
  // 队列只保存尚未交给 IPC transport 的记录，长度始终受 queueLimit 约束。
  private readonly queue: FrontendLogEntry[] = [];
  // Error/对象按实例去重；原始值没有对象身份，改用短时间指纹。
  private readonly seenErrors = new WeakSet<object>();
  private readonly primitiveErrorFingerprints = new Map<string, number>();
  /** 同步窗口期内用于拦截预期 `window` `error` 事件的临时过滤器（如 Custom Element 销毁回调）。 */
  private readonly windowErrorFilters = new Set<(event: ErrorEvent) => boolean>();
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private flushPromise: Promise<void> | undefined;
  private droppedEntries = 0;
  private transportWarningShown = false;
  private consoleCleanup: (() => void) | undefined;
  private globalErrorCleanup: (() => void) | undefined;

  constructor(options: FrontendLoggingOptions = {}) {
    const consoleTarget = options.console ?? console;
    this.transport = options.transport ?? sendToTauri;
    this.hasTauriRuntime = options.isTauriRuntime ?? hasDesktopBridge;
    this.now = options.now ?? Date.now;
    this.queueLimit = Math.max(1, options.queueLimit ?? DEFAULT_QUEUE_LIMIT);
    this.batchSize = Math.max(1, options.batchSize ?? DEFAULT_BATCH_SIZE);
    this.flushDelayMs = options.flushDelayMs ?? DEFAULT_FLUSH_DELAY_MS;
    this.messageLimit = options.messageLimit ?? DEFAULT_MESSAGE_LIMIT;
    // 必须在改写 console 之前保存绑定后的原方法，供镜像输出和管线自身报错使用。
    this.originalConsole = Object.fromEntries(
      (Object.keys(CONSOLE_LEVELS) as ForwardedConsoleMethod[]).map((method) => [
        method,
        consoleTarget[method].bind(consoleTarget),
      ]),
    ) as OriginalConsole;
  }

  write(level: FrontendLogLevel, source: FrontendLogSource, args: readonly unknown[]): void {
    const consoleMethod = level === "trace" ? "debug" : level;
    // logger 自身直接调用原 console，避免再进入 console wrapper 而重复转发。
    this.originalConsole[consoleMethod](...args);
    this.enqueue(level, source, args);
    // 被 catch 后只写日志的错误同样要上报：静默失败比崩溃更难被发现。
    // 三个全局异常入口走 captureException 自己上报，这里只接 logger.error / console.error。
    if (level === "error" && (source === "logger" || source === "console")) {
      this.report(source, pickReportableError(args), serializeLogArguments(args, this.messageLimit));
    }
  }

  captureException(
    source: ExceptionSource,
    error: unknown,
    context: string,
  ): void {
    if (this.hasSeenException(error)) return;
    this.write("error", source, [context, error]);
    exceptionReporter?.(source, error, context);
  }

  /** 崩溃上报复用这里的去重；logger 本身不依赖上报实现。 */
  private report(source: ExceptionSource, error: unknown, context: string): void {
    if (!exceptionReporter || this.hasSeenException(error)) return;
    exceptionReporter(source, error, context);
  }

  installConsoleForwarding(target: Console = console): () => void {
    // 同一个 bridge 只安装一次，避免开发环境重复初始化时层层包装。
    if (this.consoleCleanup) return this.consoleCleanup;

    const restorations: Array<() => void> = [];
    for (const method of Object.keys(CONSOLE_LEVELS) as ForwardedConsoleMethod[]) {
      const original = target[method].bind(target);
      // 新模块可能先求值、旧模块随后才卸载。挂载时重取已还原的 console，
      // 不把模块构造阶段捕获的上一代 wrapper 留在新 logger 的镜像输出里。
      this.originalConsole[method] = original;
      const wrapper = (...args: unknown[]) => {
        original(...args);
        this.enqueue(CONSOLE_LEVELS[method], "console", args);
      };
      target[method] = wrapper as Console[typeof method];
      restorations.push(() => {
        // 若其他代码后来再次替换了该方法，清理时不能覆盖对方的新实现。
        if (target[method] === wrapper) target[method] = original as Console[typeof method];
      });
    }

    this.consoleCleanup = () => {
      restorations.forEach((restore) => restore());
      this.consoleCleanup = undefined;
    };
    return this.consoleCleanup;
  }

  /**
   * 注册临时全局 `error` 事件过滤器：命中返回 true 时阻止本次事件作为未捕获异常记录和上报。
   * 在 `window` 目标本身上，后注册的 `addEventListener("error")` 会晚于全局监听执行，
   * 需要同步兜住底层回调（如 Custom Element `disconnectedCallback`）抛错时必须经这里前置过滤。
   */
  addWindowErrorFilter(filter: (event: ErrorEvent) => boolean): () => void {
    this.windowErrorFilters.add(filter);
    return () => {
      this.windowErrorFilters.delete(filter);
    };
  }

  installGlobalErrorHandlers(target: Window = window): () => void {
    if (this.globalErrorCleanup) return this.globalErrorCleanup;

    const onError = (event: ErrorEvent) => {
      for (const filter of this.windowErrorFilters) {
        if (filter(event)) {
          event.preventDefault();
          return;
        }
      }
      const error = event.error ?? {
        message: event.message,
        filename: event.filename,
        line: event.lineno,
        column: event.colno,
      };
      this.captureException("windowError", error, "Unhandled window error");
    };
    const onUnhandledRejection = (event: PromiseRejectionEvent) => {
      this.captureException(
        "unhandledRejection",
        event.reason,
        "Unhandled promise rejection",
      );
    };
    const onPageHide = () => {
      // WebView 关闭时只能尽力刷新；不能阻塞 pagehide 等待异步 IPC。
      void this.flush();
    };

    target.addEventListener("error", onError);
    target.addEventListener("unhandledrejection", onUnhandledRejection);
    target.addEventListener("pagehide", onPageHide);
    this.globalErrorCleanup = () => {
      target.removeEventListener("error", onError);
      target.removeEventListener("unhandledrejection", onUnhandledRejection);
      target.removeEventListener("pagehide", onPageHide);
      this.globalErrorCleanup = undefined;
    };
    return this.globalErrorCleanup;
  }

  async flush(): Promise<void> {
    // 所有并发 flush 共享同一个 drain，确保批次顺序稳定且不会重复发送。
    if (this.flushPromise) return this.flushPromise;
    this.clearFlushTimer();
    if (!this.hasTauriRuntime() || (this.queue.length === 0 && this.droppedEntries === 0)) {
      return;
    }

    this.flushPromise = this.drainQueue().finally(() => {
      this.flushPromise = undefined;
      if (this.queue.length > 0 || this.droppedEntries > 0) this.scheduleFlush();
    });
    return this.flushPromise;
  }

  dispose(): void {
    this.clearFlushTimer();
    this.consoleCleanup?.();
    this.globalErrorCleanup?.();
    this.queue.length = 0;
    this.droppedEntries = 0;
  }

  private enqueue(
    level: FrontendLogLevel,
    source: FrontendLogSource,
    args: readonly unknown[],
  ): void {
    if (!this.hasTauriRuntime()) return;

    if (this.queue.length >= this.queueLimit) {
      // 优先保留较新的诊断信息，并在下一批中补发一条汇总警告。
      this.queue.shift();
      this.droppedEntries += 1;
    }
    this.queue.push({
      level,
      source,
      occurredAtMs: this.now(),
      message: serializeLogArguments(args, this.messageLimit),
    });

    if (level === "error") {
      // 错误日志不等待普通节流窗口，但仍合并同一轮事件循环中的连续错误。
      queueMicrotask(() => void this.flush());
    } else {
      this.scheduleFlush();
    }
  }

  private scheduleFlush(): void {
    if (this.flushTimer || this.flushPromise) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      void this.flush();
    }, this.flushDelayMs);
  }

  private clearFlushTimer(): void {
    if (!this.flushTimer) return;
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
  }

  private async drainQueue(): Promise<void> {
    while (this.queue.length > 0 || this.droppedEntries > 0) {
      const batch: FrontendLogEntry[] = [];
      if (this.droppedEntries > 0) {
        // 汇总记录占用一个批次名额，确保发送数量不会突破 batchSize。
        batch.push({
          level: "warn",
          source: "logger",
          occurredAtMs: this.now(),
          message: `${this.droppedEntries} frontend log entries were dropped because the queue was full`,
        });
        this.droppedEntries = 0;
      }
      batch.push(...this.queue.splice(0, Math.max(0, this.batchSize - batch.length)));

      try {
        await this.transport(batch);
        this.transportWarningShown = false;
      } catch (error) {
        // IPC 不可用时丢弃旧批次，避免日志管线无限重试并持续占用内存。
        this.queue.length = 0;
        this.droppedEntries = 0;
        if (!this.transportWarningShown) {
          this.transportWarningShown = true;
          // 使用未包装的 console 报告管线故障，避免故障日志再次进入同一管线。
          this.originalConsole.warn("Failed to forward frontend logs to Tauri", error);
        }
        break;
      }
    }
  }

  private hasSeenException(error: unknown): boolean {
    if ((typeof error === "object" && error !== null) || typeof error === "function") {
      // React ErrorBoundary、window.error 和 unhandledrejection 可能上报同一个 Error 实例。
      const object = error as object;
      if (this.seenErrors.has(object)) return true;
      this.seenErrors.add(object);
      return false;
    }

    const now = this.now();
    // 字符串等原始 rejection reason 只能在很短的窗口内按内容去重。
    const fingerprint = serializeLogArguments([error], 512);
    const previous = this.primitiveErrorFingerprints.get(fingerprint);
    this.primitiveErrorFingerprints.set(fingerprint, now);
    for (const [key, timestamp] of this.primitiveErrorFingerprints) {
      if (now - timestamp > DUPLICATE_ERROR_WINDOW_MS) {
        this.primitiveErrorFingerprints.delete(key);
      }
    }
    return previous !== undefined && now - previous <= DUPLICATE_ERROR_WINDOW_MS;
  }
}

// 应用级单例保证 logger、console 和全局异常入口共用同一队列与去重状态。
const frontendLoggerBridge = new FrontendLoggerBridge();

export const logger = {
  trace: (...args: unknown[]) => frontendLoggerBridge.write("trace", "logger", args),
  debug: (...args: unknown[]) => frontendLoggerBridge.write("debug", "logger", args),
  info: (...args: unknown[]) => frontendLoggerBridge.write("info", "logger", args),
  warn: (...args: unknown[]) => frontendLoggerBridge.write("warn", "logger", args),
  error: (...args: unknown[]) => frontendLoggerBridge.write("error", "logger", args),
  flush: () => frontendLoggerBridge.flush(),
};

let loggingUsers = 0;

/** 返回当前应用拥有的清理；同模块有多个使用者时，最后一个离开才撤销全局监听。 */
export function installFrontendLogging(): () => void {
  loggingUsers += 1;
  frontendLoggerBridge.installConsoleForwarding();
  frontendLoggerBridge.installGlobalErrorHandlers();
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    if (--loggingUsers !== 0) return;
    void frontendLoggerBridge.flush();
    frontendLoggerBridge.dispose();
  };
}

/**
 * 注册未捕获异常的上报回调；React ErrorBoundary 与窗口事件经同一入口按 Error 实例去重，
 * catch 中先记录再抛出的同一个异常不会重复上报。
 */
export function setExceptionReporter(reporter: ExceptionReporter | undefined): void {
  exceptionReporter = reporter;
}

/** 注册临时 `window` `error` 过滤器，返回注销函数；供底层 DOM 清理在同步窗口内降级已知框架异常。 */
export function addWindowErrorFilter(
  filter: (event: ErrorEvent) => boolean,
): () => void {
  return frontendLoggerBridge.addWindowErrorFilter(filter);
}

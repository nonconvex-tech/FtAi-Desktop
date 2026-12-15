import { addWindowErrorFilter } from "@/lib/logger";

/**
 * 内置浏览器 Guest 的生命周期判定。
 *
 * 从 BrowserPanel 抽出来的纯判断：组件里的这些分支依赖 webview 与窗口焦点事件，没法直接测。
 */

/** 宿主停在的失败类别，与 BrowserPanel 的 failure.code 同一取值。 */
export type BrowserGuestFailureCode = number | "renderer" | "setup";

/**
 * 窗口重新获得焦点或标签重新激活时发现没有 webview：要不要自动新建。
 *
 * - 自动恢复进行中：恢复定时器自己会建，这里再建就是两个。
 * - 停在「网页进程已停止」错误页（无响应被移除、崩溃重试用尽）：只等明确的重新加载
 *   （错误页按钮、⌘R、Agent 的 browser_reload）。移除一个持有焦点的 webview 会让宿主窗口
 *   立刻收到 focus（实测），不挡住就会把刚移除的页面马上建回来，错误页一闪而过。
 * - 其余（还没建过、上次创建出错、网络加载失败）：照常新建。
 */
export function shouldAutoCreateMissingGuest(state: {
  recovering: boolean;
  failureCode: BrowserGuestFailureCode | null;
}): boolean {
  if (state.recovering) return false;
  return state.failureCode !== "renderer";
}

export interface WebViewDisconnectErrorInput {
  readonly message?: string;
  readonly filename?: string;
  readonly error?: unknown;
}

const NOT_ITERABLE_PATTERN = /\bnot iterable\b|Symbol\(Symbol\.iterator\)/i;
const ELECTRON_WEBVIEW_DISCONNECT_STACK_PATTERN =
  /WebViewElement\.disconnectedCallback|node:electron\/js2c\//;
const ELECTRON_INTERNAL_FILENAME_PREFIX = "node:electron/js2c/";

function readErrorText(error: unknown): { message: string; stack: string } {
  if (error instanceof Error) {
    return { message: error.message, stack: error.stack ?? "" };
  }
  if (typeof error === "object" && error !== null) {
    const record = error as { message?: unknown; stack?: unknown };
    return {
      message: typeof record.message === "string" ? record.message : "",
      stack: typeof record.stack === "string" ? record.stack : "",
    };
  }
  return { message: typeof error === "string" ? error : "", stack: "" };
}

/**
 * 判断全局 `error` 事件是否来自 Electron `<webview>` 摘除时的已知内部异常。
 *
 * Electron 44 中 `WebViewElement.disconnectedCallback` 会同步调用 `detachGuest` →
 * `invokeSync("GUEST_VIEW_MANAGER_DETACH_GUEST")`。当宿主页或 Guest 正在销毁导致同步 IPC
 * 返回 `null` 时，Electron 内部 `const [err, res] = null` 会抛出不可迭代异常。
 * 仅在消息特征与 Electron 内部来源同时命中时返回 true，避免吞掉无关运行时错误。
 */
export function isElectronWebViewDisconnectError(
  input: WebViewDisconnectErrorInput,
): boolean {
  const { message: errorMessage, stack } = readErrorText(input.error);
  const message = errorMessage || input.message || "";
  if (!NOT_ITERABLE_PATTERN.test(message)) return false;

  const filename = input.filename ?? "";
  if (filename.startsWith(ELECTRON_INTERNAL_FILENAME_PREFIX)) return true;
  return ELECTRON_WEBVIEW_DISCONNECT_STACK_PATTERN.test(stack);
}

/**
 * 同步摘除包含 `<webview>` 的宿主容器，并兜住 Custom Element 回调上报到 `window` 的已知异常。
 *
 * 按 HTML Custom Elements 规范，DOM 移除同步触发 `WebViewElement.disconnectedCallback` 时，
 * 回调内抛出的异常不会被外层 `try/catch` 接住，而是由 Blink 同步派发全局 `window` `error` 事件。
 * 由于在 `window` 目标本身上后注册的监听会晚于 `logger` 已安装的全局监听执行，必须通过
 * `addWindowErrorFilter` 在全局入口处前置拦截，并在未安装全局日志的独立环境里用兜底监听抑制
 * 控制台未捕获报错；命中已知 Electron 摘除异常时降级交由 `onError` 记录。
 */
export function removeGuestContainer(
  container: { remove(): void },
  onError: (error: unknown) => void,
  options?: {
    target?: Pick<Window, "addEventListener" | "removeEventListener">;
    registerWindowErrorFilter?: (filter: (event: ErrorEvent) => boolean) => () => void;
  },
): void {
  const target = options?.target ?? (typeof window !== "undefined" ? window : undefined);
  const registerFilter = options?.registerWindowErrorFilter ?? addWindowErrorFilter;
  let caught: unknown;
  let hasCaught = false;
  const matchAndCapture = (event: ErrorEvent): boolean => {
    if (!isElectronWebViewDisconnectError({
      message: event.message,
      filename: event.filename,
      error: event.error,
    })) {
      return false;
    }
    if (!hasCaught) {
      hasCaught = true;
      caught = event.error ?? event.message;
    }
    return true;
  };
  const handleFallbackWindowError = (event: ErrorEvent) => {
    if (event.defaultPrevented || !matchAndCapture(event)) return;
    event.preventDefault();
  };

  const unregisterFilter = registerFilter(matchAndCapture);
  target?.addEventListener("error", handleFallbackWindowError);
  try {
    container.remove();
  } catch (error) {
    if (!hasCaught) {
      hasCaught = true;
      caught = error;
    }
  } finally {
    unregisterFilter();
    target?.removeEventListener("error", handleFallbackWindowError);
  }

  if (hasCaught) onError(caught);
}

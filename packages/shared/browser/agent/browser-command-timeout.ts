/**
 * 浏览器调试命令的通用超时包装。
 *
 * 放在 packages/shared 下，主进程（内置浏览器）与渲染进程（后续外部浏览器的命令转发）都能引用。
 * 只负责「到点不再等」，不负责断开调试连接：断不断开是调用方按各自通道定的策略。
 */

/** 调试命令在时限内没有返回。用 instanceof 识别，不靠报错文字前缀。 */
export class BrowserCommandTimeoutError extends Error {
  readonly method: string;
  readonly timeoutMs: number;

  constructor(method: string, timeoutMs: number) {
    super(`Timed out after ${timeoutMs}ms waiting for command ${method}`);
    this.name = "BrowserCommandTimeoutError";
    this.method = method;
    this.timeoutMs = timeoutMs;
  }
}

/**
 * 给一条调试命令加时限：到点仍未返回就以 `BrowserCommandTimeoutError` 拒绝。
 *
 * 原命令不会因此被取消——页面卡死时它会一直挂着，要等调用方断开连接才会被拒绝。
 * 那个迟到的拒绝由这里挂的处理函数接住，结果已经交出去了，再 reject 是空操作，
 * 不会变成未处理的拒绝。
 */
export function withCommandTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  method: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new BrowserCommandTimeoutError(method, timeoutMs)), timeoutMs);
    operation.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

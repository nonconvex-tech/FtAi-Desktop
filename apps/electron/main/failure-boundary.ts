/**
 * 主进程里失败的出口：IPC 处理器与更新器都在这里补全诊断并上报，内层只抛不报。宿主进程的失败另有自己的诊断，见 sentry.ts。
 */
import { randomBytes } from "node:crypto";
import { readAppError, redact, reportingOf, type AppError, type ErrorCategory } from "@shared/errors";
import { IpcError } from "@shared/ipc/result";

export type FailureSink = (error: unknown, failure: AppError) => void;

/** 生命线上的错误码所在的域。 */
const LIFELINE = ["updater/", "storage/"];
/** 非生命线的超时与服务端错误每几次报一次。 */
const SAMPLE_ONE_IN = 10;

let sink: FailureSink | undefined;
const reportedErrors = new WeakSet<object>();
const reportedKinds = new Set<string>();

/** 接上 Sentry；没有配置上报时不接，失败只进日志。 */
export function setFailureSink(next: FailureSink | undefined): void {
  sink = next;
}

/** 按类别决定要不要报。`random` 取 [0, 1)，只在抽样时用。 */
export function shouldReport(category: ErrorCategory, code: string, random: number): boolean {
  const reporting = reportingOf(category);
  if (reporting !== "lifeline_or_sampled") return reporting === "always";
  return LIFELINE.some((domain) => code.startsWith(domain)) || random < 1 / SAMPLE_ONE_IN;
}

/**
 * 失败离开主进程的地方调用，返回交给界面的完整分类。没分类的 `IpcError` 是普通业务失败，返回 undefined、不报；
 * 不是 `IpcError` 的是没料到的异常，按 `unknown` 报。
 */
export function atBoundary(operation: string, error: unknown): AppError | undefined {
  const classified = error instanceof IpcError ? readAppError(error.code, error.details) : undefined;
  if (error instanceof IpcError && !classified) return undefined;

  const cause = classified?.diagnostic.cause ?? (error instanceof Error ? error.message : String(error));
  const failure: AppError = {
    category: classified?.category ?? "unknown",
    code: classified?.code ?? "main/unexpected",
    userAction: classified?.userAction ?? [],
    diagnostic: {
      ...classified?.diagnostic,
      operation,
      cause: redact(cause),
      traceId: randomBytes(8).toString("hex"),
    },
  };
  const kind = `${operation}\n${failure.code}\n${failure.category}`;
  // 更新器先发事件、再让请求失败，两处是同一个错误；定时重试的操作同一种失败每次运行也只报一次
  if (!markReported(error) && !reportedKinds.has(kind) && shouldReport(failure.category, failure.code, Math.random())) {
    // 没料到的异常每一种都可能不同，靠错误对象去重，不按种类合并
    if (classified) reportedKinds.add(kind);
    sink?.(error, failure);
  }
  return failure;
}

/** 记下这个错误与它的底层原因；其中一个已经记过时返回 true。 */
function markReported(error: unknown): boolean {
  const objects = [error, error instanceof Error ? error.cause : undefined].filter(
    (item): item is object => typeof item === "object" && item !== null,
  );
  const seen = objects.some((item) => reportedErrors.has(item));
  for (const item of objects) reportedErrors.add(item);
  return seen;
}

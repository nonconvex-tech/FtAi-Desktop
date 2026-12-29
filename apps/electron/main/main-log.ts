/**
 * 主进程自己的日志：控制台一份，应用日志文件一份。诊断包只收日志文件，生命线上的状况只写控制台的话，用户导出来的包里查不到。
 * 要不要上报另说，见 failure-boundary.ts。
 */
import type { FrontendLogLevel } from "@shared/ipc/logger";
import { appendMainProcessLog } from "./ipc/logger.ipc";

export function mainLog(level: Extract<FrontendLogLevel, "info" | "warn" | "error">, message: string, error?: unknown): void {
  const text = error === undefined ? message : `${message} ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`;
  console[level](text);
  appendMainProcessLog(level, text);
}

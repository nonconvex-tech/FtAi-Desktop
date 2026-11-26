import { defineInvoke, type IpcContractGroup } from "./contract";

export type FrontendLogLevel = "trace" | "debug" | "info" | "warn" | "error";
export type FrontendLogSource =
  | "logger"
  | "console"
  | "vue"
  | "windowError"
  | "unhandledRejection";

export interface FrontendLogEntry {
  level: FrontendLogLevel;
  source: FrontendLogSource;
  occurredAtMs: number;
  message: string;
}

/** 渲染进程日志批量落盘到主进程的按天滚动日志文件。 */
export const loggerIpc = {
  /** 单批超过上限时以 `frontend_log_batch_too_large` 失败；渲染进程已按更小的批次切分。 */
  appendFrontendLogs: defineInvoke<{ entries: FrontendLogEntry[] }, boolean>("ftai_frontend_logs"),
} as const satisfies IpcContractGroup;

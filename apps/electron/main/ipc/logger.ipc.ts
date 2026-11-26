import { app, BrowserWindow } from "electron";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { loggerIpc, type FrontendLogEntry, type FrontendLogLevel } from "@shared/ipc/logger";
import { handle } from "./handle";

export type { FrontendLogEntry, FrontendLogLevel, FrontendLogSource } from "@shared/ipc/logger";

/**
 * 常量配置与限制（与原 Rust 实现 src-tauri/src/logging.rs 严格 1:1 对齐）
 */
export const MAX_FRONTEND_LOG_BATCH_SIZE = 100;
export const MAX_FRONTEND_LOG_MESSAGE_BYTES = 16 * 1024; // 16 KB
export const MAX_KEEP_LOG_FILES = 14;
export const FRONTEND_LOG_BATCH_TOO_LARGE = "frontend_log_batch_too_large";

/**
 * 获取应用日志存储根目录（优先使用 Electron 标准 logs 目录，回退至 ~/.ftai/logs）
 */
export function getAppLogDir(): string {
  try {
    if (app && typeof app.getPath === "function") {
      return app.getPath("logs");
    }
  } catch {
    // 忽略未就绪或测试环境异常
  }
  return path.join(os.homedir(), ".ftai", "logs");
}

/**
 * 安全截断 UTF-8 字符串到指定字节数，避免截断在多字节字符中间
 */
export function truncateUtf8(str: string, maxBytes: number): string {
  if (!str || typeof str !== "string") return "";
  const buf = Buffer.from(str, "utf8");
  if (buf.length <= maxBytes) {
    return str;
  }

  let sliceEnd = maxBytes;
  while (sliceEnd > 0) {
    const candidate = buf.subarray(0, sliceEnd).toString("utf8");
    if (!candidate.endsWith("\uFFFD")) {
      return candidate;
    }
    sliceEnd -= 1;
  }

  return buf.subarray(0, maxBytes).toString("utf8");
}

/**
 * 获取按天滚动的日志文件名 (YYYY-MM-DD.log)
 */
export function getDailyLogFilename(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}.log`;
}

/** 应用日志的一条：渲染进程报来的几种来源，加上宿主进程。 */
export type AppLogEntry = Omit<FrontendLogEntry, "source"> & { source: FrontendLogEntry["source"] | "host" };

/**
 * 格式化单条日志文本行
 */
export function formatLogLine(
  entry: AppLogEntry,
  windowLabel: string = "main",
): string {
  const date = new Date(entry.occurredAtMs || Date.now());
  const isoTime = date.toISOString();
  const level = (entry.level || "info").toUpperCase();
  const source = entry.source || "logger";
  const message = truncateUtf8(entry.message || "", MAX_FRONTEND_LOG_MESSAGE_BYTES);
  return `[${isoTime}] [${level}] (${source}) [window=${windowLabel}]: ${message}\n`;
}

/**
 * 清理超出保留天数的陈旧日志文件（保留最新的 maxKeepFiles 个日切文件）
 */
export function cleanOldLogFiles(
  logDir: string,
  maxKeepFiles: number = MAX_KEEP_LOG_FILES,
): void {
  try {
    if (!fs.existsSync(logDir)) return;
    const files = fs.readdirSync(logDir);
    const logFiles = files
      .filter((file) => /^\d{4}-\d{2}-\d{2}\.log$/.test(file))
      .sort();

    if (logFiles.length > maxKeepFiles) {
      const filesToDelete = logFiles.slice(0, logFiles.length - maxKeepFiles);
      for (const file of filesToDelete) {
        try {
          fs.unlinkSync(path.join(logDir, file));
        } catch {
          // 忽略删除单个文件失败
        }
      }
    }
  } catch {
    // 忽略目录读取异常
  }
}

/**
 * 校验前端上报批次大小
 */
export function validateBatchSize(size: number): void {
  if (size > MAX_FRONTEND_LOG_BATCH_SIZE) {
    throw new Error(FRONTEND_LOG_BATCH_TOO_LARGE);
  }
}

/**
 * 追加写入前端日志至本地文件
 */
export function appendFrontendLogs(
  entries: AppLogEntry[],
  windowLabel: string = "main",
  customLogDir?: string,
): boolean {
  if (!Array.isArray(entries)) {
    return true;
  }
  validateBatchSize(entries.length);
  if (entries.length === 0) {
    return true;
  }

  const logDir = customLogDir || getAppLogDir();
  try {
    fs.mkdirSync(logDir, { recursive: true });
  } catch {
    // 忽略创建失败
  }

  cleanOldLogFiles(logDir, MAX_KEEP_LOG_FILES);

  const logFilePath = path.join(logDir, getDailyLogFilename());
  const formattedContent = entries.map((e) => formatLogLine(e, windowLabel)).join("");

  fs.appendFileSync(logFilePath, formattedContent, "utf8");
  return true;
}

/**
 * 主进程直写应用日志文件，与前端日志同文件、同格式，便于用户反馈包中前后串联排查。
 * 落盘失败绝不能反向影响调用方业务，故整体吞掉异常。
 */
export function appendMainProcessLog(
  level: FrontendLogLevel,
  message: string,
  customLogDir?: string,
): void {
  try {
    appendFrontendLogs(
      [{ level, source: "logger", occurredAtMs: Date.now(), message }],
      "main",
      customLogDir,
    );
  } catch {
    // 忽略日志落盘异常
  }
}

/**
 * 宿主进程 stderr 的输出（它来不及自己记日志的，如 panic），与其他进程的日志同文件、同格式，来源记为 host，正文前带 logger 名。
 * 宿主自己写的日志同样是这个格式（apps/rust-host/crates/host/src/log.rs）。落盘失败不影响宿主，整体吞掉异常。
 */
export function appendHostLogs(
  records: readonly { ts: number; level: FrontendLogLevel; name: string; message: string }[],
  customLogDir?: string,
): void {
  try {
    appendFrontendLogs(
      records.map((record) => ({ level: record.level, source: "host", occurredAtMs: record.ts, message: `[${record.name}] ${record.message}` })),
      "host",
      customLogDir,
    );
  } catch {
    // 忽略日志落盘异常
  }
}

/**
 * MCP App 诊断同时镜像到 Electron 主进程控制台，开发者无需先猜测 Renderer 日志目录。
 * 只镜像带固定前缀的宿主诊断；第三方 App 控制台与 HTML/Tool Result 不进入此通道。
 */
export function mirrorMcpAppDiagnostics(
  entries: FrontendLogEntry[],
  windowLabel: string,
  consoleTarget: Pick<Console, "info" | "warn" | "error"> = console,
): void {
  for (const entry of entries) {
    if (!entry.message.startsWith("[mcp-app]")) continue;
    const message = `[McpAppRenderer] [window=${windowLabel}] ${entry.message}`;
    if (entry.level === "error") {
      consoleTarget.error(message);
    } else if (entry.level === "warn") {
      consoleTarget.warn(message);
    } else {
      consoleTarget.info(message);
    }
  }
}

/**
 * 注册前端日志 IPC 路由
 */
export function registerLoggerIpc(getMainWindow?: () => BrowserWindow | null): void {
  handle(loggerIpc.appendFrontendLogs, ({ entries }, event) => {
    let windowLabel = "main";
    try {
      const senderWindow = BrowserWindow.fromWebContents(event.sender);
      const mainWindow = getMainWindow ? getMainWindow() : null;
      if (senderWindow && mainWindow && senderWindow !== mainWindow) {
        windowLabel = `sub-${senderWindow.id}`;
      }
    } catch {
      // 忽略窗口获取异常
    }
    mirrorMcpAppDiagnostics(entries, windowLabel);
    return appendFrontendLogs(entries, windowLabel);
  });
}

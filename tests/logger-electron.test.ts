import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  appendFrontendLogs,
  validateBatchSize,
  truncateUtf8,
  formatLogLine,
  mirrorMcpAppDiagnostics,
  getDailyLogFilename,
  cleanOldLogFiles,
  MAX_FRONTEND_LOG_BATCH_SIZE,
  MAX_FRONTEND_LOG_MESSAGE_BYTES,
  MAX_KEEP_LOG_FILES,
  FRONTEND_LOG_BATCH_TOO_LARGE,
  type FrontendLogEntry,
} from "../apps/electron/main/ipc/logger.ipc";

describe("Frontend Logger Electron Main IPC (STUB-07)", () => {
  let testLogDir: string;

  beforeEach(() => {
    testLogDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ftai-logger-test-")));
  });

  afterEach(() => {
    try {
      fs.rmSync(testLogDir, { recursive: true, force: true });
    } catch {
      // 忽略清理异常
    }
  });

  describe("Validation & Utilities", () => {
    it("validates batch size limit (<= 100 passes, > 100 throws)", () => {
      expect(() => validateBatchSize(10)).not.toThrow();
      expect(() => validateBatchSize(MAX_FRONTEND_LOG_BATCH_SIZE)).not.toThrow();
      expect(() => validateBatchSize(MAX_FRONTEND_LOG_BATCH_SIZE + 1)).toThrowError(
        FRONTEND_LOG_BATCH_TOO_LARGE,
      );
    });

    it("truncates UTF-8 strings safely at character boundaries", () => {
      const shortStr = "Hello World";
      expect(truncateUtf8(shortStr, 100)).toBe(shortStr);

      const chineseStr = "你好世界，这是一个测试日志";
      const truncated = truncateUtf8(chineseStr, 10);
      // 10 字节最多容纳 3 个三字节中文字符（9字节）
      expect(Buffer.byteLength(truncated, "utf8")).toBeLessThanOrEqual(10);
      expect(truncated.endsWith("\uFFFD")).toBe(false);
      expect(chineseStr.startsWith(truncated)).toBe(true);

      const emojiStr = "🚀🎉✨🔥💡";
      const truncatedEmoji = truncateUtf8(emojiStr, 6);
      expect(Buffer.byteLength(truncatedEmoji, "utf8")).toBeLessThanOrEqual(6);
      expect(truncatedEmoji.endsWith("\uFFFD")).toBe(false);
    });

    it("formats log line with timestamp, level, source, and window label", () => {
      const entry: FrontendLogEntry = {
        level: "error",
        source: "vue",
        occurredAtMs: 1771234567890,
        message: "Component failed to render",
      };

      const line = formatLogLine(entry, "main");
      expect(line).toContain("[ERROR]");
      expect(line).toContain("(vue)");
      expect(line).toContain("[window=main]");
      expect(line).toContain("Component failed to render");
      expect(line.endsWith("\n")).toBe(true);
    });

    it("generates correct daily log filename", () => {
      const date = new Date(2026, 7, 19); // 2026-08-19
      expect(getDailyLogFilename(date)).toBe("2026-08-19.log");
    });

    it("mirrors only MCP App diagnostics to the Electron console", () => {
      const calls = { info: [] as string[], warn: [] as string[], error: [] as string[] };
      const consoleTarget = {
        info: (message: string) => calls.info.push(message),
        warn: (message: string) => calls.warn.push(message),
        error: (message: string) => calls.error.push(message),
      };

      mirrorMcpAppDiagnostics([
        {
          level: "info",
          source: "logger",
          occurredAtMs: Date.now(),
          message: "[mcp-app] lifecycle {\"phase\":\"resource_read\"}",
        },
        {
          level: "error",
          source: "logger",
          occurredAtMs: Date.now(),
          message: "[mcp-app] lifecycle {\"result\":\"rejected\"}",
        },
        {
          level: "error",
          source: "logger",
          occurredAtMs: Date.now(),
          message: "unrelated failure",
        },
      ], "main", consoleTarget);

      expect(calls.info).toHaveLength(1);
      expect(calls.error).toHaveLength(1);
      expect(calls.error[0]).toContain("[McpAppRenderer] [window=main]");
      expect(calls.warn).toHaveLength(0);
    });
  });

  describe("Log Appender & Daily Rotation", () => {
    it("appends log entries into today's log file", () => {
      const entries: FrontendLogEntry[] = [
        {
          level: "info",
          source: "logger",
          occurredAtMs: Date.now(),
          message: "Application initialized",
        },
        {
          level: "warn",
          source: "console",
          occurredAtMs: Date.now(),
          message: "Slow response detected",
        },
      ];

      const res = appendFrontendLogs(entries, "main", testLogDir);
      expect(res).toBe(true);

      const todayLogFile = path.join(testLogDir, getDailyLogFilename());
      expect(fs.existsSync(todayLogFile)).toBe(true);

      const content = fs.readFileSync(todayLogFile, "utf8");
      expect(content).toContain("[INFO] (logger) [window=main]: Application initialized");
      expect(content).toContain("[WARN] (console) [window=main]: Slow response detected");
    });

    it("appends multiple batches sequentially without overwriting", () => {
      appendFrontendLogs(
        [
          {
            level: "debug",
            source: "logger",
            occurredAtMs: Date.now(),
            message: "Batch 1 message",
          },
        ],
        "main",
        testLogDir,
      );

      appendFrontendLogs(
        [
          {
            level: "info",
            source: "logger",
            occurredAtMs: Date.now(),
            message: "Batch 2 message",
          },
        ],
        "sub-2",
        testLogDir,
      );

      const todayLogFile = path.join(testLogDir, getDailyLogFilename());
      const content = fs.readFileSync(todayLogFile, "utf8");
      expect(content).toContain("[window=main]: Batch 1 message");
      expect(content).toContain("[window=sub-2]: Batch 2 message");
    });

    it("handles empty log entries array gracefully", () => {
      expect(appendFrontendLogs([], "main", testLogDir)).toBe(true);
    });

    it("rejects batch larger than MAX_FRONTEND_LOG_BATCH_SIZE", () => {
      const largeBatch: FrontendLogEntry[] = Array.from({ length: 101 }, (_, i) => ({
        level: "info",
        source: "logger",
        occurredAtMs: Date.now(),
        message: `Log #${i}`,
      }));

      expect(() => appendFrontendLogs(largeBatch, "main", testLogDir)).toThrowError(
        FRONTEND_LOG_BATCH_TOO_LARGE,
      );
    });
  });

  describe("Log Retention Policy (14 days cleanup)", () => {
    it("cleans up older log files beyond MAX_KEEP_LOG_FILES", () => {
      // 创建 20 个历史日期文件
      for (let i = 1; i <= 20; i++) {
        const dayStr = String(i).padStart(2, "0");
        const filename = `2026-07-${dayStr}.log`;
        fs.writeFileSync(path.join(testLogDir, filename), `Log content for day ${i}\n`);
      }

      const beforeFiles = fs
        .readdirSync(testLogDir)
        .filter((f) => f.endsWith(".log"));
      expect(beforeFiles.length).toBe(20);

      cleanOldLogFiles(testLogDir, MAX_KEEP_LOG_FILES);

      const afterFiles = fs
        .readdirSync(testLogDir)
        .filter((f) => f.endsWith(".log"))
        .sort();
      expect(afterFiles.length).toBe(MAX_KEEP_LOG_FILES); // 14
      // 最旧的 6 个文件 (01 ~ 06) 被清理，保留 07 ~ 20
      expect(afterFiles[0]).toBe("2026-07-07.log");
      expect(afterFiles[afterFiles.length - 1]).toBe("2026-07-20.log");
    });
  });
});

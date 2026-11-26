import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { app } from "electron";
import {
  parseBrowserDownloadSnapshot,
  type BrowserDownloadSnapshot,
} from "@shared/browser/browser-download";
import { firstUnknownBrowserField, isBrowserRecord } from "@shared/browser/browser-schema";

const HISTORY_VERSION = 2;
const BROWSER_DIRECTORY_NAME = "browser";
const HISTORY_FILE_NAME = "download-history.json";
const MAX_HISTORY_FILE_BYTES = 2 * 1024 * 1024;
const PRIVATE_DIRECTORY_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;

export interface BrowserDownloadHistoryEntry extends BrowserDownloadSnapshot {
  savePath: string;
  sourceUrl: string | null;
}

export interface BrowserDownloadHistoryStore {
  load(): BrowserDownloadHistoryEntry[];
  save(entries: readonly BrowserDownloadHistoryEntry[]): void;
}

function isSafeSavePath(value: unknown, status: BrowserDownloadSnapshot["status"]): value is string {
  if (typeof value !== "string" || value.length > 4096 || value.includes("\0")) return false;
  if (!value) return status !== "completed";
  return path.isAbsolute(value);
}

function isSafeSourceUrl(value: unknown): value is string | null {
  if (value === null) return true;
  if (typeof value !== "string" || value.length > 8192 || value.includes("\0")) return false;
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:")
      && !url.username
      && !url.password;
  } catch {
    return false;
  }
}

function parseHistoryEntry(value: unknown): BrowserDownloadHistoryEntry | null {
  if (!isBrowserRecord(value)) return null;
  const snapshotFields = [
    "downloadId",
    "guestWebContentsId",
    "filename",
    "origin",
    "mimeType",
    "receivedBytes",
    "totalBytes",
    "createdAtMs",
    "updatedAtMs",
    "completedAtMs",
    "status",
    "canResume",
    "canCopyLink",
    "errorCode",
  ] as const;
  if (firstUnknownBrowserField(value, [...snapshotFields, "savePath", "sourceUrl"])) return null;
  const snapshotValue = Object.fromEntries(snapshotFields.map((field) => [field, value[field]]));
  const snapshot = parseBrowserDownloadSnapshot(snapshotValue);
  if (
    !snapshot
    || !isSafeSavePath(value.savePath, snapshot.status)
    || !isSafeSourceUrl(value.sourceUrl)
    || snapshot.canCopyLink !== Boolean(value.sourceUrl)
  ) return null;
  return { ...snapshot, savePath: value.savePath, sourceUrl: value.sourceUrl };
}

function parseLegacyHistoryEntry(value: unknown): BrowserDownloadHistoryEntry | null {
  if (!isBrowserRecord(value)) return null;
  const legacyFields = [
    "downloadId",
    "guestWebContentsId",
    "filename",
    "origin",
    "mimeType",
    "receivedBytes",
    "totalBytes",
    "createdAtMs",
    "updatedAtMs",
    "completedAtMs",
    "status",
    "canResume",
    "errorCode",
  ] as const;
  if (firstUnknownBrowserField(value, [...legacyFields, "savePath"])) return null;
  const snapshot = parseBrowserDownloadSnapshot({
    ...Object.fromEntries(legacyFields.map((field) => [field, value[field]])),
    canCopyLink: false,
  });
  if (!snapshot || !isSafeSavePath(value.savePath, snapshot.status)) return null;
  return { ...snapshot, savePath: value.savePath, sourceUrl: null };
}

function ensurePrivateDirectory(directory: string): boolean {
  try {
    fs.mkdirSync(directory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
    const stats = fs.lstatSync(directory);
    if (stats.isSymbolicLink() || !stats.isDirectory()) return false;
    if (process.platform !== "win32") fs.chmodSync(directory, PRIVATE_DIRECTORY_MODE);
    return true;
  } catch {
    return false;
  }
}

/** 下载路径只落在主进程私有文件中；Renderer 的公共快照不包含 savePath。 */
export class FileBrowserDownloadHistoryStore implements BrowserDownloadHistoryStore {
  private historyPath(): string | null {
    const browserDirectory = path.join(app.getPath("userData"), BROWSER_DIRECTORY_NAME);
    return ensurePrivateDirectory(browserDirectory)
      ? path.join(browserDirectory, HISTORY_FILE_NAME)
      : null;
  }

  load(): BrowserDownloadHistoryEntry[] {
    const historyPath = this.historyPath();
    if (!historyPath || !fs.existsSync(historyPath)) return [];
    try {
      const stats = fs.lstatSync(historyPath);
      if (stats.isSymbolicLink() || !stats.isFile() || stats.size > MAX_HISTORY_FILE_BYTES) {
        throw new Error("unsafe_history_file");
      }
      if (process.platform !== "win32") fs.chmodSync(historyPath, PRIVATE_FILE_MODE);
      const value: unknown = JSON.parse(fs.readFileSync(historyPath, "utf8"));
      if (!isBrowserRecord(value) || firstUnknownBrowserField(value, ["version", "entries"])) {
        throw new Error("invalid_history_shape");
      }
      if ((value.version !== 1 && value.version !== HISTORY_VERSION) || !Array.isArray(value.entries)) {
        throw new Error("unsupported_history_version");
      }
      const entries = value.entries.map(
        value.version === 1 ? parseLegacyHistoryEntry : parseHistoryEntry,
      );
      if (entries.some((entry) => !entry)) throw new Error("invalid_history_entry");
      if (value.version === 1) this.save(entries as BrowserDownloadHistoryEntry[]);
      return entries as BrowserDownloadHistoryEntry[];
    } catch (error) {
      console.warn("[BrowserDownloadHistory] 无法读取下载历史", {
        errorName: error instanceof Error ? error.message : "unknown",
      });
      return [];
    }
  }

  save(entries: readonly BrowserDownloadHistoryEntry[]): void {
    const historyPath = this.historyPath();
    if (!historyPath) {
      console.warn("[BrowserDownloadHistory] 下载历史目录不可用");
      return;
    }
    const temporaryPath = path.join(
      path.dirname(historyPath),
      `.download-history-${process.pid}-${randomUUID()}.tmp`,
    );
    try {
      const serialized = JSON.stringify({ version: HISTORY_VERSION, entries }, null, 2) + "\n";
      if (Buffer.byteLength(serialized) > MAX_HISTORY_FILE_BYTES) {
        throw new Error("history_file_too_large");
      }
      fs.writeFileSync(temporaryPath, serialized, { mode: PRIVATE_FILE_MODE, flag: "wx" });
      const file = fs.openSync(temporaryPath, "r+");
      try {
        fs.fsyncSync(file);
      } finally {
        fs.closeSync(file);
      }
      fs.renameSync(temporaryPath, historyPath);
      if (process.platform !== "win32") fs.chmodSync(historyPath, PRIVATE_FILE_MODE);
    } catch (error) {
      try {
        if (fs.existsSync(temporaryPath)) fs.unlinkSync(temporaryPath);
      } catch {
        // 临时文件清理失败不覆盖原始持久化错误。
      }
      console.warn("[BrowserDownloadHistory] 无法保存下载历史", {
        errorName: error instanceof Error ? error.message : "unknown",
      });
    }
  }
}

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { app } from "electron";
import {
  firstUnknownBrowserField,
  isBrowserRecord,
} from "@shared/browser/browser-schema";
import {
  BROWSER_BLANK_URL,
  isAllowedBrowserTabUrl,
} from "@shared/browser/browser-navigation";

/**
 * 单条导航记录。`pageState` 是 Chromium 序列化的页面状态（滚动位置、表单值），
 * 与 Codex 桌面端内置浏览器保存的页面状态是同一种数据、同一个来源
 * （`webContents.navigationHistory.getAllEntries()`）。
 */
export interface NavigationEntrySnapshot {
  url: string;
  title: string;
  pageState?: string;
}

export interface BrowserNavigationHistoryRecord {
  index: number;
  entries: NavigationEntrySnapshot[];
  updatedAtMs: number;
}

export interface BrowserNavigationHistoryStore {
  load(): Record<string, BrowserNavigationHistoryRecord>;
  save(tabs: Readonly<Record<string, BrowserNavigationHistoryRecord>>): void;
}

const HISTORY_VERSION = 1;
const BROWSER_DIRECTORY_NAME = "browser";
const HISTORY_FILE_NAME = "navigation-history.json";
const MAX_HISTORY_FILE_BYTES = 8 * 1024 * 1024;
const PRIVATE_DIRECTORY_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const MAX_URL_CHARS = 8192;
const MAX_TITLE_CHARS = 4096;
/** 实测 Codex 内置浏览器保存的 pageState 中位 1.5KB、最大 49KB；留出十倍余量，不做微调。 */
const MAX_PAGE_STATE_CHARS = 512 * 1024;
/** 一次不受控的 pushState 风暴不该无限增长；只保留当前位置附近最近的若干条。 */
const MAX_ENTRIES_PER_TAB = 100;

function isSafeEntryUrl(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_URL_CHARS && isAllowedBrowserTabUrl(value);
}

function parseNavigationEntry(value: unknown): NavigationEntrySnapshot | null {
  if (!isBrowserRecord(value)) return null;
  if (firstUnknownBrowserField(value, ["url", "title", "pageState"])) return null;
  if (!isSafeEntryUrl(value.url)) return null;
  if (typeof value.title !== "string" || value.title.length > MAX_TITLE_CHARS) return null;
  if (value.pageState !== undefined) {
    if (typeof value.pageState !== "string" || value.pageState.length > MAX_PAGE_STATE_CHARS) {
      return null;
    }
    return { url: value.url, title: value.title, pageState: value.pageState };
  }
  return { url: value.url, title: value.title };
}

function parseNavigationRecord(value: unknown): BrowserNavigationHistoryRecord | null {
  if (!isBrowserRecord(value)) return null;
  if (firstUnknownBrowserField(value, ["index", "entries", "updatedAtMs"])) return null;
  if (!Array.isArray(value.entries) || value.entries.length === 0) return null;
  const entries = value.entries.map(parseNavigationEntry);
  if (entries.some((entry) => !entry)) return null;
  if (
    typeof value.index !== "number"
    || !Number.isInteger(value.index)
    || value.index < 0
    || value.index >= entries.length
  ) return null;
  if (typeof value.updatedAtMs !== "number" || !Number.isFinite(value.updatedAtMs)) return null;
  return {
    index: value.index,
    entries: entries as NavigationEntrySnapshot[],
    updatedAtMs: value.updatedAtMs,
  };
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

/**
 * 滤掉 `about:blank` 占位条目并把 index 换算到过滤后的数组里；没有真实条目时返回 null。
 *
 * 空白页从来不是用户访问过的地址，只是 Guest attach 必须有个 src 才留下的痕迹。
 * 它留在栈里会让"后退"退回一个用户没访问过的空白页，也会在下一次落盘时被当成
 * 真实历史存下来，所以读写两侧都要滤。
 */
export function stripBlankEntries(
  record: BrowserNavigationHistoryRecord,
): BrowserNavigationHistoryRecord | null {
  if (!record.entries.some((entry) => entry.url === BROWSER_BLANK_URL)) return record;

  const entries: NavigationEntrySnapshot[] = [];
  // 原位置若正好被滤掉，就落到它后面第一条真实条目：用户上次停在空白页，
  // 恢复到"下一个真实页面"比退回上一个更接近他当时的去向。
  let index = -1;
  for (const [position, entry] of record.entries.entries()) {
    if (entry.url === BROWSER_BLANK_URL) continue;
    if (index === -1 && position >= record.index) index = entries.length;
    entries.push(entry);
  }
  if (entries.length === 0) return null;

  return {
    ...record,
    // 原位置之后全是空白页时只能往回落，最后一条真实条目就是最接近的去向
    index: index === -1 ? entries.length - 1 : index,
    entries,
  };
}

/** 只保留当前活动位置附近最近的若干条，两端裁剪并把 index 换算到裁剪后的数组里。 */
export function clampNavigationRecord(
  record: BrowserNavigationHistoryRecord,
): BrowserNavigationHistoryRecord {
  if (record.entries.length <= MAX_ENTRIES_PER_TAB) return record;
  const half = Math.floor(MAX_ENTRIES_PER_TAB / 2);
  const start = Math.min(
    Math.max(record.index - half, 0),
    record.entries.length - MAX_ENTRIES_PER_TAB,
  );
  return {
    ...record,
    index: record.index - start,
    entries: record.entries.slice(start, start + MAX_ENTRIES_PER_TAB),
  };
}

/**
 * 每个标签的导航栈落主进程私有文件，不进 localStorage：`pageState` 单条可达数十 KB，
 * 侧栏标签快照那份 localStorage 装的是所有会话共用的一个键，扛不住这个体量。
 */
export class FileBrowserNavigationHistoryStore implements BrowserNavigationHistoryStore {
  private historyPath(): string | null {
    const browserDirectory = path.join(app.getPath("userData"), BROWSER_DIRECTORY_NAME);
    return ensurePrivateDirectory(browserDirectory)
      ? path.join(browserDirectory, HISTORY_FILE_NAME)
      : null;
  }

  load(): Record<string, BrowserNavigationHistoryRecord> {
    const historyPath = this.historyPath();
    if (!historyPath || !fs.existsSync(historyPath)) return {};
    try {
      const stats = fs.lstatSync(historyPath);
      if (stats.isSymbolicLink() || !stats.isFile() || stats.size > MAX_HISTORY_FILE_BYTES) {
        throw new Error("unsafe_history_file");
      }
      if (process.platform !== "win32") fs.chmodSync(historyPath, PRIVATE_FILE_MODE);
      const value: unknown = JSON.parse(fs.readFileSync(historyPath, "utf8"));
      if (!isBrowserRecord(value) || firstUnknownBrowserField(value, ["version", "tabs"])) {
        throw new Error("invalid_history_shape");
      }
      if (value.version !== HISTORY_VERSION || !isBrowserRecord(value.tabs)) {
        throw new Error("unsupported_history_version");
      }
      const result: Record<string, BrowserNavigationHistoryRecord> = {};
      for (const [tabId, rawRecord] of Object.entries(value.tabs)) {
        const record = parseNavigationRecord(rawRecord);
        if (record) result[tabId] = record;
      }
      return result;
    } catch (error) {
      console.warn("[BrowserNavigationHistory] 无法读取导航历史", {
        errorName: error instanceof Error ? error.message : "unknown",
      });
      return {};
    }
  }

  save(tabs: Readonly<Record<string, BrowserNavigationHistoryRecord>>): void {
    const historyPath = this.historyPath();
    if (!historyPath) {
      console.warn("[BrowserNavigationHistory] 导航历史目录不可用");
      return;
    }
    const temporaryPath = path.join(
      path.dirname(historyPath),
      `.navigation-history-${process.pid}-${randomUUID()}.tmp`,
    );
    try {
      const serialized = JSON.stringify({ version: HISTORY_VERSION, tabs }, null, 2) + "\n";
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
      console.warn("[BrowserNavigationHistory] 无法保存导航历史", {
        errorName: error instanceof Error ? error.message : "unknown",
      });
    }
  }
}

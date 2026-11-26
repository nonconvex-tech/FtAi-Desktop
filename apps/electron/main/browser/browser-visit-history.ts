/**
 * 内置浏览器的浏览历史。
 *
 * 数据模型照搬 Chromium 的两表设计：`urls` 按地址聚合（标题、图标、访问次数），
 * `visits` 逐次追加。这样历史列表既能按地址去重展示，也保得住「同一页今天来过两次」。
 *
 * 没有沿用 Chromium 的 History SQLite 库，是因为那由 `//chrome` 层的 HistoryService
 * 维护，而 Electron 只包含 `//content` 层——我们的 Session 目录里根本不会出现 History 库。
 */
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { app } from "electron";
import { normalizeSearchTerm } from "@shared/browser/browser-omnibox";
import { autocompleteMatch, matchBehavior, stripUrlPrefix } from "@shared/browser/browser-match";
import {
  computeFrecency,
  DEFAULT_FRECENCY_SETTINGS,
  type FrecencyVisit,
} from "@shared/browser/browser-frecency";
import {
  firstUnknownBrowserField,
  isBrowserRecord,
} from "@shared/browser/browser-schema";
import type { VisitSuggestion } from "@shared/browser/browser-visit";
import {
  BROWSER_BLANK_URL,
  extractSearchQuery,
  isAllowedBrowserTabUrl,
  isVisitTransition,
  type VisitTransition,
} from "@shared/browser/browser-navigation";

// 来源类型是跨进程约定，定义在共享层；这里转出去，主进程侧的调用方不必绕道
export { isVisitTransition, type VisitTransition };

/** 地址级信息：标题与图标属于地址，不属于某一次访问。 */
export interface VisitedUrlRecord {
  title: string;
  faviconUrl?: string;
  visitCount: number;
  lastVisitMs: number;
}

/** 单次访问。 */
export interface VisitRecord {
  url: string;
  visitMs: number;
  transition: VisitTransition;
}

export interface BrowserVisitHistoryData {
  urls: Record<string, VisitedUrlRecord>;
  visits: VisitRecord[];
}

export interface BrowserVisitHistoryStore {
  load(): BrowserVisitHistoryData;
  save(data: Readonly<BrowserVisitHistoryData>, strict?: boolean): void;
}

const HISTORY_VERSION = 1;
const BROWSER_DIRECTORY_NAME = "browser";
const HISTORY_FILE_NAME = "visit-history.json";
const MAX_HISTORY_FILE_BYTES = 16 * 1024 * 1024;
const PRIVATE_DIRECTORY_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const MAX_URL_CHARS = 8192;
const MAX_TITLE_CHARS = 4096;
const MAX_FAVICON_CHARS = 65_536;
/** 保留期与条数上限双保险：前者贴合「上个月看的还能找到」，后者防极端情况撑爆文件。 */
export const VISIT_RETENTION_DAYS = 90;
export const MAX_VISIT_RECORDS = 10_000;

export function emptyVisitHistory(): BrowserVisitHistoryData {
  return { urls: {}, visits: [] };
}

/** 空白页不是「访问过的页面」，和它不该出现在前进后退栈里是同一个道理。 */
export function isRecordableVisitUrl(value: unknown): value is string {
  return typeof value === "string"
    && value.length <= MAX_URL_CHARS
    && value !== BROWSER_BLANK_URL
    && isAllowedBrowserTabUrl(value);
}

export function recordVisit(
  data: BrowserVisitHistoryData,
  visit: VisitRecord,
): BrowserVisitHistoryData {
  const existing = data.urls[visit.url];
  return {
    urls: {
      ...data.urls,
      [visit.url]: {
        // 保住已回填的标题与图标：did-navigate 早于 page-title-updated，
        // 每次访问都重置的话，回填过的标题会被下一次访问抹掉
        ...existing,
        title: existing?.title ?? "",
        visitCount: (existing?.visitCount ?? 0) + 1,
        lastVisitMs: visit.visitMs,
      },
    },
    visits: [...data.visits, visit],
  };
}

export function annotateUrl(
  data: BrowserVisitHistoryData,
  url: string,
  patch: { title?: string; faviconUrl?: string | null },
): BrowserVisitHistoryData {
  const existing = data.urls[url];
  // 没访问过的地址不凭空建条目：标题/图标是地址的属性，不是地址本身
  if (!existing) return data;

  const next: VisitedUrlRecord = { ...existing };
  if (patch.title !== undefined) next.title = patch.title;
  if (patch.faviconUrl !== undefined) {
    if (patch.faviconUrl === null) delete next.faviconUrl;
    else next.faviconUrl = patch.faviconUrl;
  }
  return { urls: { ...data.urls, [url]: next }, visits: data.visits };
}

export function pruneVisitHistory(
  data: BrowserVisitHistoryData,
  nowMs: number,
): BrowserVisitHistoryData {
  const earliest = nowMs - VISIT_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  const withinRetention = data.visits.filter((visit) => visit.visitMs >= earliest);
  // 条数上限是兜底：保留期正常时轮不到它，异常爆量时防止文件失控
  const visits = withinRetention.length > MAX_VISIT_RECORDS
    ? withinRetention.slice(withinRetention.length - MAX_VISIT_RECORDS)
    : withinRetention;
  if (visits.length === data.visits.length) return data;

  // 计数按留下的访问重算，否则砍掉旧访问后计数仍是历史总数，和列表里能看到的对不上
  const counts = new Map<string, number>();
  for (const visit of visits) counts.set(visit.url, (counts.get(visit.url) ?? 0) + 1);

  const urls: Record<string, VisitedUrlRecord> = {};
  for (const [url, record] of Object.entries(data.urls)) {
    const visitCount = counts.get(url);
    // 没有任何访问指向的地址是孤儿，留着只会让 urls 只涨不减
    if (!visitCount) continue;
    urls[url] = { ...record, visitCount };
  }
  return { urls, visits };
}

/** 建议条数上限：再多下拉就盖住页面了，也超出了用户一眼能扫的范围。 */
export const MAX_VISIT_SUGGESTIONS = 8;
/**
 * 访问记录按地址分组，供 frecency 采样使用。
 *
 * frecency 只看最近若干次访问，而 `urls` 里只有计数与最后访问时间，
 * 因此必须回到 `visits` 取逐次记录。
 */
function buildVisitsByUrl(data: BrowserVisitHistoryData): Map<string, FrecencyVisit[]> {
  const grouped = new Map<string, FrecencyVisit[]>();
  for (const visit of data.visits) {
    const list = grouped.get(visit.url);
    if (list) list.push(visit);
    else grouped.set(visit.url, [visit]);
  }
  return grouped;
}

/**
 * 按输入匹配历史地址，URL 与标题都参与。
 *
 * 基于 `urls` 而非 `visits`：建议列表里同一个地址只该出现一次，
 * 哪怕它被访问过十几遍。
 */
/** 取地址的域名；`file://` 之类没有域名的返回 null，它们不参与图标共享。 */
function hostOf(url: string): string | null {
  try {
    return new URL(url).host || null;
  } catch {
    return null;
  }
}

/** 域名 → 该域名下已知的一个图标。用最近访问的那条，图标换新后能跟上。 */
function buildFaviconByHost(data: BrowserVisitHistoryData): Map<string, string> {
  const freshest = new Map<string, { faviconUrl: string; lastVisitMs: number }>();
  for (const [url, record] of Object.entries(data.urls)) {
    if (!record.faviconUrl) continue;
    const host = hostOf(url);
    if (!host) continue;
    const current = freshest.get(host);
    if (!current || record.lastVisitMs > current.lastVisitMs) {
      freshest.set(host, { faviconUrl: record.faviconUrl, lastVisitMs: record.lastVisitMs });
    }
  }
  return new Map([...freshest].map(([host, entry]) => [host, entry.faviconUrl]));
}

export function searchVisitedUrls(
  data: BrowserVisitHistoryData,
  query: unknown,
  nowMs: number,
  limit = MAX_VISIT_SUGGESTIONS,
  recent = false,
): VisitSuggestion[] {
  if (typeof query !== "string") return [];
  const needle = query.trim();
  // 空输入不给建议：刚点进地址栏就弹一堆东西，只会挡住想直接键入的人
  if (!needle && !recent) return [];

  const faviconByHost = buildFaviconByHost(data);
  const visitsByUrl = buildVisitsByUrl(data);
  const typedCounts = new Map<string, number>();
  for (const visit of data.visits) {
    if (visit.transition === "typed") typedCounts.set(visit.url, (typedCounts.get(visit.url) ?? 0) + 1);
  }

  // 上游匹配前会剥掉协议前缀：留着 `https://` 会让「URL 以输入开头」永远不成立。
  const searchString = stripUrlPrefix(needle);
  const candidates: Array<{
    suggestion: VisitSuggestion;
    frecency: number;
    lastVisitMs: number;
    typed: boolean;
    searchable: boolean;
  }> = [];
  for (const [url, record] of Object.entries(data.urls)) {
    // 搜索结果页已经以搜索词的形式表达，无需把同一件事再画成网页记录
    if (extractSearchQuery(url)) continue;
    // 同域名下任意一条的图标都能顶上：Chromium 只在图标变化时才发
    // page-favicon-updated，同站内换页时后续条目根本收不到通知
    const faviconUrl = record.faviconUrl ?? faviconByHost.get(hostOf(url) ?? "");
    const typed = (typedCounts.get(url) ?? 0) > 0;
    const frecency = computeFrecency(
      DEFAULT_FRECENCY_SETTINGS,
      { visitCount: record.visitCount, visits: visitsByUrl.get(url) ?? [] },
      nowMs,
    );
    candidates.push({
      suggestion: {
        url,
        title: record.title,
        ...(faviconUrl ? { faviconUrl } : {}),
        visitCount: record.visitCount,
        lastVisitMs: record.lastVisitMs,
        ...(typed ? { typedCount: typedCounts.get(url) } : {}),
        frecency,
      },
      frecency,
      lastVisitMs: record.lastVisitMs,
      typed,
      searchable: true,
    });
  }

  // 空输入只按最近访问排：此时用户想的是「我刚看过什么」，不是「哪个最常用」。
  if (!needle) {
    return [...candidates]
      .sort((a, b) => b.lastVisitMs - a.lastVisitMs)
      .slice(0, limit)
      .map((entry) => entry.suggestion);
  }

  const matching = (behavior: typeof matchBehavior[keyof typeof matchBehavior]) => candidates
    .filter((entry) => autocompleteMatch({
      searchString,
      url: entry.suggestion.url,
      title: entry.suggestion.title,
      visitCount: entry.suggestion.visitCount,
      typed: entry.typed,
      behavior,
    }))
    .sort((a, b) => b.frecency - a.frecency || b.lastVisitMs - a.lastVisitMs);

  // 先只认词首，命中不足再放宽到任意位置——上游的 MATCH_BOUNDARY 两趟查询，
  // 目的是让「词首命中」的强相关结果优先占满列表，弱命中只在不够时才补位。
  const boundary = matching(matchBehavior.Boundary);
  if (boundary.length >= limit) return boundary.slice(0, limit).map((entry) => entry.suggestion);
  const seen = new Set(boundary.map((entry) => entry.suggestion.url));
  const relaxed = matching(matchBehavior.Anywhere).filter((entry) => !seen.has(entry.suggestion.url));
  return [...boundary, ...relaxed].slice(0, limit).map((entry) => entry.suggestion);
}

/** 搜索词建议的条数上限：它挤占的是历史地址的位置，留少数几条即可。 */
export const MAX_QUERY_SUGGESTIONS = 2;

/**
 * 从历史里翻出匹配的搜索词。
 *
 * 搜过的词往往还会再搜，直接给出来比让用户重打一遍省事。排序同样按 frecency，
 * 同一个词在多个引擎搜过时合并计数。
 */
export function searchVisitedQueries(
  data: BrowserVisitHistoryData,
  query: unknown,
  nowMs: number,
  limit = MAX_QUERY_SUGGESTIONS,
  recent = false,
): string[] {
  if (typeof query !== "string") return [];
  const needle = query.trim().toLowerCase();
  if (!needle && !recent) return [];

  const visitsByUrl = buildVisitsByUrl(data);
  const scores = new Map<string, number>();
  const labels = new Map<string, string>();
  for (const [url, record] of Object.entries(data.urls)) {
    const term = extractSearchQuery(url);
    if (!term || !term.toLowerCase().includes(needle)) continue;
    // 原样输入的那个词不必再建议一遍，首行「搜索网页」已经是它了
    if (term.toLowerCase() === needle) continue;
    // 与地址候选同一套 frecency：搜过的词和去过的地址在同一个下拉里比较，
    // 用两套尺度会让两类候选的相对顺序变得不可解释。
    const frecency = Math.max(
      0,
      computeFrecency(
        DEFAULT_FRECENCY_SETTINGS,
        { visitCount: record.visitCount, visits: visitsByUrl.get(url) ?? [] },
        nowMs,
      ),
    );
    const key = normalizeSearchTerm(term);
    labels.set(key, labels.get(key) ?? term);
    scores.set(key, recent ? Math.max(scores.get(key) ?? 0, record.lastVisitMs) : (scores.get(key) ?? 0) + frecency);
  }

  return [...scores.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([term]) => labels.get(term)!);
}

/** 删除一个地址及其全部访问，对应建议项右侧的 ✕。 */
export function forgetUrl(
  data: BrowserVisitHistoryData,
  url: string,
): BrowserVisitHistoryData {
  if (!data.urls[url]) return data;
  const urls = { ...data.urls };
  delete urls[url];
  return { urls, visits: data.visits.filter((visit) => visit.url !== url) };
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

function parseUrlRecord(value: unknown): VisitedUrlRecord | null {
  if (!isBrowserRecord(value)) return null;
  if (firstUnknownBrowserField(value, ["title", "faviconUrl", "visitCount", "lastVisitMs"])) {
    return null;
  }
  if (typeof value.title !== "string" || value.title.length > MAX_TITLE_CHARS) return null;
  if (
    typeof value.visitCount !== "number"
    || !Number.isInteger(value.visitCount)
    || value.visitCount < 0
  ) return null;
  if (typeof value.lastVisitMs !== "number" || !Number.isFinite(value.lastVisitMs)) return null;
  if (value.faviconUrl !== undefined) {
    if (typeof value.faviconUrl !== "string" || value.faviconUrl.length > MAX_FAVICON_CHARS) {
      return null;
    }
    return {
      title: value.title,
      faviconUrl: value.faviconUrl,
      visitCount: value.visitCount,
      lastVisitMs: value.lastVisitMs,
    };
  }
  return { title: value.title, visitCount: value.visitCount, lastVisitMs: value.lastVisitMs };
}

function parseVisitRecord(value: unknown): VisitRecord | null {
  if (!isBrowserRecord(value)) return null;
  if (firstUnknownBrowserField(value, ["url", "visitMs", "transition"])) return null;
  // 文件可能被人改过，落盘的地址同样要过协议白名单——恢复路径不经过导航守卫
  if (!isRecordableVisitUrl(value.url)) return null;
  if (typeof value.visitMs !== "number" || !Number.isFinite(value.visitMs)) return null;
  if (!isVisitTransition(value.transition)) return null;
  return { url: value.url, visitMs: value.visitMs, transition: value.transition };
}

/**
 * 浏览历史落主进程私有文件。
 *
 * 不进 localStorage：它是所有会话共用的一个键，而这份数据会长到上万条。
 */
export class FileBrowserVisitHistoryStore implements BrowserVisitHistoryStore {
  private historyPath(): string | null {
    const browserDirectory = path.join(app.getPath("userData"), BROWSER_DIRECTORY_NAME);
    return ensurePrivateDirectory(browserDirectory)
      ? path.join(browserDirectory, HISTORY_FILE_NAME)
      : null;
  }

  load(): BrowserVisitHistoryData {
    const historyPath = this.historyPath();
    if (!historyPath || !fs.existsSync(historyPath)) return emptyVisitHistory();
    try {
      const stats = fs.lstatSync(historyPath);
      if (stats.isSymbolicLink() || !stats.isFile() || stats.size > MAX_HISTORY_FILE_BYTES) {
        throw new Error("unsafe_history_file");
      }
      if (process.platform !== "win32") fs.chmodSync(historyPath, PRIVATE_FILE_MODE);
      const value: unknown = JSON.parse(fs.readFileSync(historyPath, "utf8"));
      if (!isBrowserRecord(value) || firstUnknownBrowserField(value, ["version", "urls", "visits"])) {
        throw new Error("invalid_history_shape");
      }
      if (value.version !== HISTORY_VERSION) throw new Error("unsupported_history_version");
      if (!isBrowserRecord(value.urls) || !Array.isArray(value.visits)) {
        throw new Error("invalid_history_shape");
      }

      const urls: Record<string, VisitedUrlRecord> = {};
      for (const [url, rawRecord] of Object.entries(value.urls)) {
        if (!isRecordableVisitUrl(url)) continue;
        const record = parseUrlRecord(rawRecord);
        if (record) urls[url] = record;
      }
      // 单条坏记录只丢它自己，不牵连整份历史
      const visits: VisitRecord[] = [];
      for (const rawVisit of value.visits) {
        const visit = parseVisitRecord(rawVisit);
        if (visit && urls[visit.url]) visits.push(visit);
      }
      return { urls, visits };
    } catch (error) {
      console.warn("[BrowserVisitHistory] 无法读取浏览历史", {
        errorName: error instanceof Error ? error.message : "unknown",
      });
      return emptyVisitHistory();
    }
  }

  save(data: Readonly<BrowserVisitHistoryData>, strict = false): void {
    const historyPath = this.historyPath();
    if (!historyPath) {
      if (strict) throw new Error("browser_history_write_failed");
      console.warn("[BrowserVisitHistory] 浏览历史目录不可用");
      return;
    }
    const temporaryPath = path.join(
      path.dirname(historyPath),
      `.visit-history-${process.pid}-${randomUUID()}.tmp`,
    );
    try {
      const serialized = JSON.stringify({ version: HISTORY_VERSION, ...data }, null, 2) + "\n";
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
      console.warn("[BrowserVisitHistory] 无法保存浏览历史", {
        errorName: error instanceof Error ? error.message : "unknown",
      });
      // 导航记史可机会性失败，用户主动删除则必须确认落盘成功，避免重启后记录复活。
      if (strict) throw new Error("browser_history_write_failed");
    }
  }
}

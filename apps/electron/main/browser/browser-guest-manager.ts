import {
  BrowserWindow,
  clipboard,
  dialog,
  Menu,
  session,
  shell,
  webContents,
  type DownloadItem,
  type Event,
  type MenuItemConstructorOptions,
  type WebContents,
  type WebPreferences,
} from "electron";
import type { BrowserFoundationManager } from "./browser-foundation.js";
import { BrowserStorageError } from "./browser-storage.js";
import { BrowserDownloadManager } from "./browser-download-manager.js";
import {
  FileBrowserNavigationHistoryStore,
  clampNavigationRecord,
  stripBlankEntries,
  type BrowserNavigationHistoryRecord,
  type BrowserNavigationHistoryStore,
} from "./browser-navigation-history.js";
import {
  BROWSER_BLANK_URL,
  BROWSER_GUEST_RESTORED_PREF_KEY,
  BROWSER_GUEST_TAB_ID_PREF_KEY,
  extractSearchQuery,
  isAllowedBrowserTabUrl,
} from "@shared/browser/browser-navigation";
import { matchTabShortcut } from "@shared/tab-shortcuts";
import {
  FileBrowserVisitHistoryStore,
  MAX_QUERY_SUGGESTIONS,
  MAX_VISIT_SUGGESTIONS,
  annotateUrl,
  forgetUrl,
  isRecordableVisitUrl,
  isVisitTransition,
  pruneVisitHistory,
  recordVisit,
  searchVisitedQueries,
  searchVisitedUrls,
  type BrowserVisitHistoryData,
  type BrowserVisitHistoryStore,
} from "./browser-visit-history.js";
import {
  parseBrowserContextMenuLabels,
  parseBrowserDialogLabels,
  type BrowserContextMenuLabels,
  type BrowserDialogLabels,
  type BrowserGuestEvent,
} from "@shared/browser/browser-guest-events";
import { isBrowserTabId } from "@shared/browser/browser-schema";
import { browserGuestIpc, type BrowserGuestConfig } from "@shared/ipc/browser-guest";
import { emit } from "../ipc/handle.js";
import { APP_ORIGIN } from "../host/web-app.js";


/**
 * 恢复收尾期间清理栈顶空白页的时间窗口。
 *
 * 这个值是拍的，没有实测依据：残留由几次内部导航先后 commit，没有事件能标志"全部落定"，
 * 只能给一个宽裕到足以覆盖它们、又短到用户来不及手动访问空白页的窗口。
 */
const BLANK_CLEANUP_WINDOW_MS = 3000;

function isAllowedNavigationUrl(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl);
    return url.protocol === "http:"
      || url.protocol === "https:"
      || (url.protocol === "about:" && url.href === "about:blank");
  } catch {
    return false;
  }
}

/**
 * 从 webview 的 `webpreferences` 原始串里取出标签 id。
 *
 * 值来自 Renderer，可能被注入，所以按 `genId("browser:")` 的产出形状严格校验；
 * 校验不过一律返回 null，退化成"这个 Guest 没有可恢复的历史"，不做任何猜测。
 */
export function parseGuestTabIdFromWebPreferences(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw) return null;
  for (const pair of raw.split(",")) {
    const separator = pair.indexOf("=");
    if (separator === -1) continue;
    if (pair.slice(0, separator).trim() !== BROWSER_GUEST_TAB_ID_PREF_KEY) continue;
    const tabId = pair.slice(separator + 1).trim();
    return isBrowserTabId(tabId) ? tabId : null;
  }
  return null;
}

/**
 * 从 webview 的 `webpreferences` 原始串里读取“是否来自快照恢复”标记。
 * 该标记只用于收紧行为（用户或 Agent 主动操作前拦截自动下载），缺省或非法值一律按 false 处理。
 */
export function parseGuestRestoredFromWebPreferences(raw: unknown): boolean {
  if (typeof raw !== "string" || !raw) return false;
  for (const pair of raw.split(",")) {
    const separator = pair.indexOf("=");
    if (separator === -1) continue;
    if (pair.slice(0, separator).trim() !== BROWSER_GUEST_RESTORED_PREF_KEY) continue;
    return pair.slice(separator + 1).trim() === "1";
  }
  return false;
}

/** 读取 Guest 当前真实已提交的导航条目；尚未提交过页面或仍停在空白页时返回 null。 */
function getCommittedNavigationEntry(
  guest: WebContents,
): { url: string; title: string } | null {
  try {
    const history = guest.navigationHistory;
    const activeIndex = history.getActiveIndex();
    const entry = activeIndex >= 0 ? history.getEntryAtIndex(activeIndex) : null;
    if (!entry || entry.url === BROWSER_BLANK_URL || !isAllowedBrowserTabUrl(entry.url)) {
      return null;
    }
    return {
      url: entry.url,
      title: typeof entry.title === "string" ? entry.title.slice(0, 4096) : "",
    };
  } catch {
    return null;
  }
}

/**
 * 读取触发本次下载的起始地址：优先取重定向链首项 `getURLChain()[0]`，与渲染进程打开/输入的
 * 原始 URL 对齐；非 http(s)/file 协议（如 blob:/data:）返回 null。
 */
function getDownloadOriginatingUrl(item: DownloadItem): string | null {
  try {
    const chain = item.getURLChain();
    const candidate = (Array.isArray(chain) && chain.length > 0 ? chain[0] : "") || item.getURL();
    if (!candidate || candidate.length > 8192 || candidate === BROWSER_BLANK_URL) return null;
    if (!isAllowedBrowserTabUrl(candidate)) return null;
    return new URL(candidate).href;
  } catch {
    return null;
  }
}

/** 只有真实的点击、按键或触控交互才视为用户已主动操作过该恢复标签（排除纯鼠标移动/滚轮）。 */
function isUserActivationInputType(type: string): boolean {
  return type === "mouseDown"
    || type === "keyDown"
    || type === "rawKeyDown"
    || type === "gestureTap"
    || type === "touchStart";
}

function cleanElectronUserAgent(userAgent: string): string {
  return userAgent
    .replace(/\sElectron\/[^\s]+/g, "")
    .replace(/\sFtAi Desktop\/[^\s]+/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/**
 * 服务器以附件下发的 PDF（如深交所的披露文件）改为内嵌，让 Chromium 的 PDF 查看器直接预览；
 * 查看器自带下载按钮，想保存仍可保存。只改顶层导航：`<a download>`、blob 下载不看响应头，不受影响。
 * 标成 `application/octet-stream` 的 PDF 即使改成内嵌 Chromium 也不预览，仍走下载。
 * @returns 改写后的响应头；不需要改写时返回 null。
 */
export function inlinePdfAttachmentHeaders(
  details: Pick<Electron.OnHeadersReceivedListenerDetails, "resourceType" | "responseHeaders">,
): Record<string, string[]> | null {
  const headers = details.responseHeaders;
  if (details.resourceType !== "mainFrame" || !headers) return null;
  // 响应头的键保留服务器原样的大小写，按小写查找
  const keyOf = (name: string) => Object.keys(headers).find((key) => key.toLowerCase() === name);
  const typeKey = keyOf("content-type");
  const dispositionKey = keyOf("content-disposition");
  if (!typeKey || !dispositionKey) return null;
  if (!/^\s*application\/pdf\b/i.test(headers[typeKey]?.[0] ?? "")) return null;
  const disposition = headers[dispositionKey]?.[0] ?? "";
  if (!/^\s*attachment\b/i.test(disposition)) return null;
  // 保留 filename 参数，查看器里点下载时沿用服务器给的文件名
  return { ...headers, [dispositionKey]: [disposition.replace(/^\s*attachment\b/i, "inline")] };
}

/**
 * 管理侧边栏 Browser Guest 的唯一安全边界。
 * Renderer 只负责展示与交互，任何 webPreferences、partition、权限和跳转都必须在这里复核。
 */
export class BrowserGuestManager {
  private readonly foundationManager: BrowserFoundationManager;
  private readonly downloadManager: BrowserDownloadManager;
  private readonly navigationHistoryStore: BrowserNavigationHistoryStore;
  private readonly visitHistoryStore: BrowserVisitHistoryStore;
  /** 懒加载常驻内存；这份数据会长到上万条，每次操作重新读盘不现实。 */
  private visitHistory: BrowserVisitHistoryData | null = null;
  private readonly configuredPartitions = new Set<string>();
  private readonly attachedGuestIds = new Set<number>();
  private readonly tabIdByGuestId = new Map<number, string>();
  private readonly hostByGuestId = new Map<number, WebContents>();
  /** 启动快照恢复的 Guest 在用户交互或 Agent 主动导航前持续留在集合里，用于拦截无手势自动下载。 */
  private readonly restoringGuestIds = new Set<number>();
  private contextMenuLabels: BrowserContextMenuLabels | null = null;
  private dialogLabels: BrowserDialogLabels | null = null;
  /** 懒加载并常驻内存；每次操作都重新读盘没有必要，写入仍是全量覆盖（与下载历史一致）。 */
  private navigationHistoryByTab: Record<string, BrowserNavigationHistoryRecord> | null = null;
  /** `will-attach-webview` 解析出的标签元数据，交给紧随其后的 `did-attach-webview` 取用。 */
  private pendingGuestAttach: { tabId: string | null; restored: boolean } | null = null;

  constructor(
    foundationManager: BrowserFoundationManager,
    downloadManager = new BrowserDownloadManager(),
    navigationHistoryStore: BrowserNavigationHistoryStore = new FileBrowserNavigationHistoryStore(),
    visitHistoryStore: BrowserVisitHistoryStore = new FileBrowserVisitHistoryStore(),
  ) {
    this.foundationManager = foundationManager;
    this.downloadManager = downloadManager;
    this.navigationHistoryStore = navigationHistoryStore;
    this.visitHistoryStore = visitHistoryStore;
  }

  getConfig(): BrowserGuestConfig {
    if (!this.foundationManager.isBrowserEnabled()) {
      throw BrowserStorageError.featureDisabled();
    }
    const prepared = this.foundationManager.getStorageManager().prepareDefault();
    const partition = prepared.descriptor.sessionPartition;
    this.installSessionPolicies(partition);
    return { partition };
  }

  setContextMenuLabels(value: unknown): boolean {
    const labels = parseBrowserContextMenuLabels(value);
    if (!labels) return false;
    this.contextMenuLabels = labels;
    return true;
  }

  setDialogLabels(value: unknown): boolean {
    const labels = parseBrowserDialogLabels(value);
    if (!labels) return false;
    this.dialogLabels = labels;
    return true;
  }

  private ensureVisitHistoryLoaded(): BrowserVisitHistoryData {
    if (!this.visitHistory) this.visitHistory = this.visitHistoryStore.load();
    return this.visitHistory;
  }

  /**
   * 记一次访问。
   *
   * 来源由 Renderer 上报而不是主进程推断：`did-navigate` 不带来源信息，
   * 而 `will-navigate` 只对页面发起的导航触发，主进程分不出地址栏输入和刷新。
   */
  recordBrowserVisit(payload: unknown): boolean {
    if (!payload || typeof payload !== "object") return false;
    const { url, transition } = payload as { url?: unknown; transition?: unknown };
    // 值来自 Renderer，可能被注入；协议白名单与来源枚举都要复核
    if (!isRecordableVisitUrl(url) || !isVisitTransition(transition)) return false;

    const next = recordVisit(this.ensureVisitHistoryLoaded(), {
      url,
      visitMs: Date.now(),
      transition,
    });
    this.visitHistory = pruneVisitHistory(next, Date.now());
    this.visitHistoryStore.save(this.visitHistory);
    return true;
  }

  /** 回填标题与图标：`did-navigate` 那一刻标题还没出来。 */
  annotateBrowserVisit(payload: unknown): boolean {
    if (!payload || typeof payload !== "object") return false;
    const { url, title, faviconUrl } = payload as {
      url?: unknown;
      title?: unknown;
      faviconUrl?: unknown;
    };
    if (!isRecordableVisitUrl(url)) return false;
    if (title !== undefined && (typeof title !== "string" || title.length > 4096)) return false;
    if (
      faviconUrl !== undefined
      && faviconUrl !== null
      && (typeof faviconUrl !== "string" || faviconUrl.length > 65_536)
    ) return false;

    this.visitHistory = annotateUrl(this.ensureVisitHistoryLoaded(), url, {
      ...(title === undefined ? {} : { title }),
      ...(faviconUrl === undefined ? {} : { faviconUrl: faviconUrl as string | null }),
    });
    this.visitHistoryStore.save(this.visitHistory);
    return true;
  }

  /**
   * 地址栏建议：搜过的词 + 去过的地址。
   *
   * 两者共用同一个条数上限——它们挤在同一个下拉里，分开算会让列表忽长忽短。
   */
  searchBrowserVisits(query: unknown, limit?: unknown, recent = false) {
    const max = typeof limit === "number" && Number.isInteger(limit) && limit > 0
      ? Math.min(limit, MAX_VISIT_SUGGESTIONS)
      : MAX_VISIT_SUGGESTIONS;
    const data = this.ensureVisitHistoryLoaded();
    const now = Date.now();
    const queries = searchVisitedQueries(data, query, now, Math.min(MAX_QUERY_SUGGESTIONS, max), recent);
    return {
      queries,
      urls: searchVisitedUrls(data, query, now, max - queries.length, recent),
    };
  }

  /**
   * 删除这些地址的全部访问记录。
   *
   * 一次收一批而不是逐个调用：批量删除时逐条走 IPC 会把整份历史反复写盘。
   */
  removeBrowserVisits(urls: unknown): number {
    const list = (Array.isArray(urls) ? urls : [urls]).filter(isRecordableVisitUrl);
    if (!list.length) return 0;

    let data = this.ensureVisitHistoryLoaded();
    let removed = 0;
    for (const url of list) {
      const next = forgetUrl(data, url);
      if (next === data) continue;
      data = next;
      removed += 1;
    }
    if (!removed) return 0;
    this.visitHistoryStore.save(data, true);
    this.visitHistory = data;
    return removed;
  }

  /** 搜索词可能来自多个引擎；只删除反解后相同的词，不误删普通网页。 */
  removeBrowserSearchQuery(query: unknown): number {
    if (typeof query !== "string" || !query.trim() || query.length > 8192) return 0;
    const key = query.trim().toLowerCase();
    return this.removeBrowserVisits(Object.keys(this.ensureVisitHistoryLoaded().urls)
      .filter((url) => extractSearchQuery(url)?.trim().toLowerCase() === key));
  }

  /** 清空全部浏览历史，对应设置里的「清除浏览数据」。 */
  clearBrowserVisits(): void {
    const empty = { urls: {}, visits: [] };
    this.visitHistoryStore.save(empty, true);
    this.visitHistory = empty;
  }

  /**
   * 供历史列表使用：按访问时间倒序，带上地址级的标题与图标。
   *
   * `query` 非空时按 URL 与标题过滤，口径与地址栏建议一致。
   */
  listBrowserVisits(query?: unknown) {
    const data = this.ensureVisitHistoryLoaded();
    const needle = typeof query === "string" ? query.trim().toLowerCase() : "";
    const faviconFallback = new Map<string, string>();
    for (const [url, record] of Object.entries(data.urls)) {
      if (!record.faviconUrl) continue;
      try {
        const host = new URL(url).host;
        if (host && !faviconFallback.has(host)) faviconFallback.set(host, record.faviconUrl);
      } catch {
        // 没有域名的地址（file://）不参与图标共享
      }
    }

    // 先逆序再按时间稳定排序：重定向链会在同一毫秒里连发多次导航，
    // 时间戳分不出先后时，后记下的那条更接近用户当前所在的位置
    return [...data.visits]
      .reverse()
      .sort((a, b) => b.visitMs - a.visitMs)
      .filter((visit) => {
        if (!needle) return true;
        const title = data.urls[visit.url]?.title ?? "";
        return visit.url.toLowerCase().includes(needle) || title.toLowerCase().includes(needle);
      })
      .map((visit) => {
        const record = data.urls[visit.url];
        let faviconUrl = record?.faviconUrl;
        if (!faviconUrl) {
          try {
            faviconUrl = faviconFallback.get(new URL(visit.url).host);
          } catch {
            faviconUrl = undefined;
          }
        }
        return {
          url: visit.url,
          visitMs: visit.visitMs,
          transition: visit.transition,
          title: record?.title ?? "",
          ...(faviconUrl ? { faviconUrl } : {}),
        };
      });
  }

  async handleDownloadAction(sender: WebContents, value: unknown): Promise<boolean> {
    return await this.downloadManager.handleAction(sender, value);
  }

  getDownloadHistory(sender: WebContents) {
    return this.downloadManager.getHistory(sender);
  }

  private ensureNavigationHistoryLoaded(): Record<string, BrowserNavigationHistoryRecord> {
    if (!this.navigationHistoryByTab) this.navigationHistoryByTab = this.navigationHistoryStore.load();
    return this.navigationHistoryByTab;
  }

  private persistNavigationHistory(): void {
    if (this.navigationHistoryByTab) this.navigationHistoryStore.save(this.navigationHistoryByTab);
  }

  /**
   * webContents.fromId 能拿到应用里任意 WebContents（主窗口、其它 Guest），
   * 只有已通过 attach 校验、记在 attachedGuestIds 里的才允许被操作。
   *
   * 导航栈与 Agent 的 CDP 控制共用这一个守卫入口：白名单只该有一份，
   * 各自再写一遍判断，迟早有一处漏掉「已销毁」或「不在白名单」的分支。
   */
  resolveManagedGuest(webContentsId: unknown): WebContents | null {
    if (!Number.isSafeInteger(webContentsId) || (webContentsId as number) <= 0) return null;
    if (!this.attachedGuestIds.has(webContentsId as number)) return null;
    const guest = webContents.fromId(webContentsId as number);
    return guest && !guest.isDestroyed() ? guest : null;
  }

  hasNavigationHistory(tabId: unknown): boolean {
    if (typeof tabId !== "string" || !tabId) return false;
    const stored = this.ensureNavigationHistoryLoaded()[tabId];
    // 口径要和恢复端一致：Renderer 据此把加载权交给主进程并挂上空白页占位，
    // 这边说"有"、恢复时滤完发现没得恢复，标签就永远停在空白页上了。
    return Boolean(stored && stripBlankEntries(stored));
  }

  /** 读取目标 Guest 当前的完整导航栈并落盘，键是我们自己的稳定 tabId，不是易变的 webContentsId。 */
  captureNavigationHistory(tabId: unknown, webContentsId: unknown): boolean {
    if (typeof tabId !== "string" || !tabId) return false;
    const guest = this.resolveManagedGuest(webContentsId);
    if (!guest) return false;
    const history = guest.navigationHistory;
    const entries = history.getAllEntries();
    // 尚未发生过一次真实导航（刚创建、仍是初始状态）没有值得保存的东西
    if (entries.length === 0) return false;
    // 摘除逻辑万一失手，空白页占位不能顺着这里进文件——存进去下次就成了"真实历史"
    const captured = stripBlankEntries({
      index: history.getActiveIndex(),
      entries: entries.map((entry) => ({
        url: entry.url,
        title: entry.title,
        ...(entry.pageState ? { pageState: entry.pageState } : {}),
      })),
      updatedAtMs: Date.now(),
    });
    if (!captured) return false;
    this.ensureNavigationHistoryLoaded()[tabId] = clampNavigationRecord(captured);
    this.persistNavigationHistory();
    return true;
  }

  /**
   * 在 `did-attach-webview` 时机把持久化导航栈还原到 Guest 上。
   *
   * 只有这一刻可行：`<webview>` 必须先有 src 才会创建 Guest，而 `restore()` 要求 Guest
   * 尚未提交过任何导航，两个条件仅在 attach 完成、src 的导航尚未 commit 的窗口里同时成立。
   * 换到 `dom-ready` 就晚了，Chromium 会直接拒绝。
   */
  private async restoreNavigationHistoryOnAttach(
    tabId: string,
    guest: WebContents,
  ): Promise<void> {
    const stored = this.ensureNavigationHistoryLoaded()[tabId];
    if (!stored) return;
    // 存量文件里可能留着历史遗留的空白页条目，恢复前先滤掉
    const record = stripBlankEntries(stored);
    if (!record) return;

    // src 那次导航会抢占当前条目，末尾补空白哨兵保护真实历史。
    const entries = [...record.entries, { url: BROWSER_BLANK_URL, title: "" }];
    let completed = false;
    const restorePosition = () => {
      if (completed || guest.isDestroyed()) return;
      completed = true;
      guest.off("did-finish-load", restorePosition);
      // 恢复被 Chromium 拒绝时栈仍只有占位页，按原策略回退直接加载。
      if (guest.navigationHistory.length() <= 1) {
        console.warn("[BrowserGuest] 导航栈恢复未生效，回退到直接加载", { tabId });
        void guest.loadURL(record.entries[record.index].url).catch(() => {});
        return;
      }
      try { guest.navigationHistory.goToIndex(record.index); }
      catch (error) {
        console.warn("[BrowserGuest] 恢复导航位置失败", { tabId, error: String(error) });
        return;
      }
      this.scheduleTrailingBlankCleanup(guest, record.index);
    };
    // restore 可能以 ERR_ABORTED 结束，甚至晚于占位页加载才返回；先订阅真实完成事件，不让 Promise 阻塞恢复。
    guest.once("did-finish-load", restorePosition);
    try {
      void guest.navigationHistory.restore({ entries, index: entries.length - 1 }).catch(() => {}).then(() => {
        if (!guest.isDestroyed() && (guest.navigationHistory.length() <= 1 || !guest.isLoadingMainFrame())) restorePosition();
      });
    } catch {
      // 同步拒绝仍走相同回退；在途 src 的完成事件负责接续，避免抢占它。
      if (!guest.isDestroyed() && (guest.navigationHistory.length() <= 1 || !guest.isLoadingMainFrame())) restorePosition();
    }
  }

  /**
   * 在有限窗口内每次导航都清一遍栈顶残留。
   *
   * 清理不能只做一次：`goToIndex` 是异步导航，紧接着那一刻 activeIndex 还指着哨兵，
   * 循环一条都摘不掉；而抢占的 about:blank 会在这之后再 commit 一次，又添一条。
   * 窗口之外不再插手，用户自己访问过的空白页不该被从前进历史里抹掉。
   */
  private scheduleTrailingBlankCleanup(guest: WebContents, restoredIndex: number): void {
    const cleanup = () => {
      if (guest.isDestroyed()) return;
      const history = guest.navigationHistory;
      // 初始 src 的空白导航可晚于第一次 goToIndex；当前哨兵不能靠 removeEntryAtIndex 摘掉，需重新选择真实位置。
      // 仅在原有恢复窗口内收尾；仍在加载时等本次 finish，避免连续打断已发出的导航。
      if (!guest.isLoadingMainFrame() && history.getEntryAtIndex(history.getActiveIndex())?.url === BROWSER_BLANK_URL) {
        try { history.goToIndex(restoredIndex); }
        catch (error) { console.warn("[BrowserGuest] 恢复时重新选择导航位置失败", { guestId: guest.id, restoredIndex, error: String(error) }); }
      } else this.dropTrailingBlankEntries(guest);
    };
    guest.on("did-navigate", cleanup);
    guest.on("did-finish-load", cleanup);
    setTimeout(() => {
      if (!guest.isDestroyed()) {
        guest.off("did-navigate", cleanup);
        guest.off("did-finish-load", cleanup);
      }
    }, BLANK_CLEANUP_WINDOW_MS);
  }

  /**
   * 摘掉栈顶连续的空白页：哨兵本身，以及抢占过程中多冒出来的那些。
   *
   * 只吃尾部连续段，遇到真实条目就停——中间夹着的空白页是用户自己访问的，不该动。
   */
  private dropTrailingBlankEntries(guest: WebContents): void {
    if (guest.isDestroyed()) return;
    try {
      const history = guest.navigationHistory;
      for (let index = history.length() - 1; index > history.getActiveIndex(); index--) {
        if (history.getEntryAtIndex(index)?.url !== BROWSER_BLANK_URL) break;
        history.removeEntryAtIndex(index);
      }
    } catch (error) {
      console.warn("[BrowserGuest] 清理空白页条目失败", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * 摘掉栈底的空白页占位。
   *
   * 从 about:blank 起步的标签（新标签页、本地产物预览）第一次导航到真实地址后，
   * 栈底会留下一条用户从未访问过的空白页。留着它，"后退"就会退回新标签页，
   * 和真实浏览器的行为不符。
   */
  private dropBlankRootEntry(guest: WebContents): void {
    if (guest.isDestroyed()) return;
    try {
      const history = guest.navigationHistory;
      // 还停在空白页本身时不能摘，否则连当前条目一起没了
      if (history.length() < 2 || history.getActiveIndex() === 0) return;
      if (history.getEntryAtIndex(0)?.url !== BROWSER_BLANK_URL) return;
      history.removeEntryAtIndex(0);
    } catch (error) {
      console.warn("[BrowserGuest] 清理空白页占位失败", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** 标签关闭时清理对应记录，避免文件只涨不减。 */
  clearNavigationHistory(tabId: unknown): void {
    if (typeof tabId !== "string" || !tabId) return;
    const tabs = this.ensureNavigationHistoryLoaded();
    if (!Object.prototype.hasOwnProperty.call(tabs, tabId)) return;
    delete tabs[tabId];
    this.persistNavigationHistory();
  }

  attachToHost(host: WebContents): void {
    this.downloadManager.registerHost(host);
    host.on("will-attach-webview", (event, webPreferences, params) => {
      let expectedPartition: string;
      try {
        expectedPartition = this.getConfig().partition;
      } catch (error) {
        console.error("[BrowserGuest] 无法准备 Guest Session", { error });
        event.preventDefault();
        return;
      }
      const partition = typeof webPreferences.partition === "string"
        ? webPreferences.partition
        : "";
      const src = typeof params.src === "string" && params.src
        ? params.src
        : "about:blank";

      // 失败关闭：Renderer 即使被注入，也不能借 webview 获得任意 preload、Node 或 Session。
      if (partition !== expectedPartition || !isAllowedNavigationUrl(src)) {
        console.warn("[BrowserGuest] 已阻止非法 Guest attach", {
          partitionAllowed: partition === expectedPartition,
          protocolAllowed: isAllowedNavigationUrl(src),
        });
        event.preventDefault();
        return;
      }

      // params 是固定白名单，自定义属性传不进来，只能借 webpreferences 捎带标签 id 与恢复标记。
      // will 与 did 对同一个 webview 严格配对、并发创建也不交错，所以暂存到紧随其后的 did 取用即可。
      this.pendingGuestAttach = {
        tabId: parseGuestTabIdFromWebPreferences(params.webpreferences),
        restored: parseGuestRestoredFromWebPreferences(params.webpreferences),
      };

      delete params.preload;
      delete (webPreferences as WebPreferences & { preloadURL?: string }).preloadURL;
      webPreferences.preload = undefined;
      webPreferences.nodeIntegration = false;
      webPreferences.nodeIntegrationInSubFrames = false;
      webPreferences.contextIsolation = true;
      webPreferences.sandbox = true;
      webPreferences.webSecurity = true;
      webPreferences.allowRunningInsecureContent = false;
      webPreferences.enableBlinkFeatures = "";
      webPreferences.disableBlinkFeatures = "";
      webPreferences.partition = expectedPartition;
      // Guest 默认背景透明：网页没画背景的地方会透出宿主的主题底色，暗色主题下就是
      // 深色底配网页默认的黑字。关掉后由 Chromium 自己画画布，表现与普通浏览器一致——
      // 没声明背景是白底，声明了 color-scheme: dark 是暗色底；Agent 截图拿到的也是不透明画面。
      webPreferences.transparent = false;
    });

    host.on("did-attach-webview", (_event, guest) => {
      // 用过即弃：下一个 Guest 若没带上自己的元数据，绝不能顺走这一个的历史或恢复标记
      const attach = this.pendingGuestAttach;
      this.pendingGuestAttach = null;
      const tabId = attach?.tabId ?? null;
      if (tabId) this.tabIdByGuestId.set(guest.id, tabId);
      if (attach?.restored) this.restoringGuestIds.add(guest.id);
      this.attachGuestPolicies(host, guest);
      if (tabId) void this.restoreNavigationHistoryOnAttach(tabId, guest);
    });
  }

  /**
   * 画中画取流的授权请求：主窗口用 `webContents.getMediaSourceId` 拿到的画面源 id 调 `getUserMedia`（`chromeMediaSource: 'tab'`）时，
   * Chromium 把这次授权请求发给「被取流的」那个页面（MediaStreamManager 的 CreateTabCaptureUIRequest 用的是目标页的主框架），
   * 所以它落在 Guest 的 Session 上，而不是主窗口的。这里只放行这一种：
   * - 被取流的是受管 Guest；
   * - 发起方是应用自己的页面（`securityOrigin` 为 ftai-app://app；网页自己发起的媒体请求，这里是网页的来源）；
   * - 不涉及摄像头和麦克风（`mediaTypes` 只列设备采集，取网页画面时为空）。
   * 画面源 id 本身只发给主窗口主框架（browser-guest.ipc.ts），并由 Chromium 绑定到发起的框架与来源。
   */
  private isAgentViewCapture(target: WebContents, permission: string, details: unknown): boolean {
    if (permission !== "media" || !this.attachedGuestIds.has(target.id)) return false;
    const { securityOrigin, mediaTypes } = (details ?? {}) as { securityOrigin?: unknown; mediaTypes?: unknown };
    // securityOrigin 是 GURL 的 spec，带结尾的斜杠；Node 的 URL 认不出自定义协议的来源，按字符串比。
    const origin = typeof securityOrigin === "string" ? securityOrigin.replace(/\/$/, "") : "";
    return origin === APP_ORIGIN && Array.isArray(mediaTypes) && mediaTypes.length === 0;
  }

  private installSessionPolicies(partition: string): void {
    if (this.configuredPartitions.has(partition)) return;
    const browserSession = session.fromPartition(partition);

    // 不提供权限提示和屏幕捕获；所有权限请求失败关闭，只有画中画取流例外（见 isAgentViewCapture）。
    browserSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
      callback(this.isAgentViewCapture(webContents, permission, details));
    });
    browserSession.setPermissionCheckHandler(() => false);
    browserSession.setDisplayMediaRequestHandler((_request, callback) => {
      callback({ video: undefined, audio: undefined });
    });
    browserSession.on("will-download", (event, item, webContents) => {
      this.handleWillDownload(event, item, webContents);
    });
    // webRequest 每个事件在一个 session 上只保留最后注册的监听；以后要再改这个 session 的响应头，合并进这里
    browserSession.webRequest.onHeadersReceived((details, callback) => {
      const responseHeaders = inlinePdfAttachmentHeaders(details);
      callback(responseHeaders ? { responseHeaders } : {});
    });
    browserSession.on("file-system-access-restricted", (_event, details, callback) => {
      // `<input type=file>` 仍由 Chromium 原生文件选择器按用户手势开放；File System
      // Access API 会授予网页更持久的目录/文件句柄，暂不开放，一律拒绝。
      console.info("[BrowserGuest] 已拒绝 File System Access API", {
        origin: details.origin,
      });
      callback("deny");
    });

    const userAgent = cleanElectronUserAgent(browserSession.getUserAgent());
    if (userAgent) browserSession.setUserAgent(userAgent);
    this.configuredPartitions.add(partition);
    console.info("[BrowserGuest] 已安装隔离 Session 策略", { partition });
  }

  /**
   * 解除该 Guest 的快照恢复下载拦截：用户经地址栏、工具栏导航（渲染进程经 IPC 告知）或 Agent 主动导航时调用。
   * 这些导航由程序发起，下载不带用户手势，不解除就会被当成恢复时的自动下载挡掉。
   */
  liftRestoredDownloadBlock(webContentsId: unknown): boolean {
    const guest = this.resolveManagedGuest(webContentsId);
    if (!guest) return false;
    this.restoringGuestIds.delete(guest.id);
    return true;
  }

  private handleWillDownload(event: Event, item: DownloadItem, guest: WebContents): void {
    const host = this.hostByGuestId.get(guest.id);
    const tabId = this.tabIdByGuestId.get(guest.id) ?? null;
    const downloadUrl = getDownloadOriginatingUrl(item);

    // 快照恢复的标签在用户真实操作前，既可能直接指向下载链接，也可能是加载完后靠 JS /
    // meta refresh 自动触发下载的页面；只要不是用户手势触发，就统一拦截且保留标记，直到用户交互或 Agent 主动导航。
    if (this.restoringGuestIds.has(guest.id)) {
      const hasUserGesture = (() => {
        try {
          return item.hasUserGesture();
        } catch {
          return false;
        }
      })();
      if (hasUserGesture) {
        this.restoringGuestIds.delete(guest.id);
      } else {
        event.preventDefault();
        console.info("[BrowserGuest] 已拦截快照恢复触发的无手势下载", {
          guestId: guest.id,
          tabId,
        });
        if (host && !host.isDestroyed() && !guest.isDestroyed()) {
          this.sendDownloadNavigation(host, guest, tabId, downloadUrl, null);
        }
        return;
      }
    }

    const activeDownloadId = this.downloadManager.handleWillDownload(event, item, guest);
    if (host && !host.isDestroyed() && !guest.isDestroyed()) {
      this.sendDownloadNavigation(host, guest, tabId, downloadUrl, activeDownloadId);
    }
  }

  private sendDownloadNavigation(
    host: WebContents,
    guest: WebContents,
    tabId: string | null,
    downloadUrl: string | null,
    activeDownloadId: string | null,
  ): void {
    const committed = getCommittedNavigationEntry(guest);
    const payload: BrowserGuestEvent = {
      type: "download-navigation",
      guestWebContentsId: guest.id,
      tabId,
      downloadUrl,
      committedUrl: committed?.url ?? null,
      committedTitle: committed?.title ?? null,
      activeDownloadId,
    };
    emit(host, browserGuestIpc.guestEvent, payload);
  }

  private attachGuestPolicies(host: WebContents, guest: WebContents): void {
    if (this.attachedGuestIds.has(guest.id)) return;
    this.attachedGuestIds.add(guest.id);
    this.hostByGuestId.set(guest.id, host);
    this.downloadManager.registerGuest(host, guest.id);

    guest.setWindowOpenHandler((details) => {
      const { url } = details;
      if (isAllowedNavigationUrl(url) && url !== "about:blank") {
        // 带 POST body 的表单无法无损转成侧栏 GET 标签，交给系统浏览器避免静默改变请求语义。
        if (details.postBody) {
          void shell.openExternal(url);
        } else if (!host.isDestroyed()) {
          const payload: BrowserGuestEvent = {
            type: "open-url",
            guestWebContentsId: guest.id,
            url,
            activate: details.disposition !== "background-tab",
          };
          emit(host, browserGuestIpc.guestEvent, payload);
        }
      }
      return { action: "deny" };
    });

    guest.on("context-menu", (_event, params) => {
      if (host.isDestroyed()) return;
      const labels = this.contextMenuLabels;
      if (!labels) {
        console.warn("[BrowserGuest] 右键菜单文案尚未初始化", { guestId: guest.id });
        return;
      }
      const pageURL = isAllowedNavigationUrl(params.pageURL)
        ? params.pageURL
        : guest.getURL();
      const linkURL = isAllowedNavigationUrl(params.linkURL) ? params.linkURL : "";
      if (!isAllowedNavigationUrl(pageURL)) return;

      const template: MenuItemConstructorOptions[] = [];
      const appendSection = (items: MenuItemConstructorOptions[]) => {
        if (!items.length) return;
        if (template.length) template.push({ type: "separator" });
        template.push(...items);
      };

      if (linkURL) {
        appendSection([
          {
            label: labels.openLink,
            click: () => {
              void guest.loadURL(linkURL).catch((error) => {
                console.warn("[BrowserGuest] 右键菜单打开链接失败", { guestId: guest.id, error });
              });
            },
          },
          {
            label: labels.openLinkNew,
            click: () => this.sendOpenUrl(host, guest.id, linkURL, true),
          },
          {
            label: labels.openLinkBackground,
            click: () => this.sendOpenUrl(host, guest.id, linkURL, false),
          },
          {
            label: labels.openLinkExternal,
            click: () => { void shell.openExternal(linkURL); },
          },
          {
            label: labels.copyLink,
            click: () => clipboard.writeText(linkURL),
          },
        ]);
      }

      // 编辑项使用 Electron role，由系统提供本地化文案、快捷键和原生编辑行为。
      if (params.isEditable) {
        appendSection([
          { role: "cut", label: labels.cut, enabled: params.editFlags.canCut },
          { role: "copy", label: labels.copy, enabled: params.editFlags.canCopy },
          { role: "paste", label: labels.paste, enabled: params.editFlags.canPaste },
          { role: "selectAll", label: labels.selectAll, enabled: params.editFlags.canSelectAll },
        ]);
      } else if (params.selectionText) {
        appendSection([{ role: "copy", label: labels.copy, enabled: params.editFlags.canCopy }]);
      }

      appendSection([
        {
          label: labels.back,
          enabled: guest.canGoBack(),
          click: () => guest.goBack(),
        },
        {
          label: labels.forward,
          enabled: guest.canGoForward(),
          click: () => guest.goForward(),
        },
        {
          label: labels.reload,
          click: () => guest.reload(),
        },
      ]);
      appendSection([
        {
          label: labels.copyPageUrl,
          click: () => clipboard.writeText(pageURL),
        },
        {
          label: labels.openExternal,
          click: () => { void shell.openExternal(pageURL); },
        },
      ]);

      const menu = Menu.buildFromTemplate(template);
      const ownerWindow = BrowserWindow.fromWebContents(host);
      // 不传 x/y，由系统锚定当前鼠标位置；保留 frame 以启用 macOS 原生的
      // Writing Tools、AutoFill 和 Services。
      menu.popup({
        ...(ownerWindow ? { window: ownerWindow } : {}),
        ...(params.frame ? { frame: params.frame } : {}),
      });
    });

    guest.on("before-input-event", (event, input) => {
      const key = input.key.toLowerCase();
      const command = input.meta || input.control;
      // 标签快捷键（⌘T、⌘⇧T、⌘⇧[ / ⌘⇧]、⌘⌥W）：Guest 拥有焦点时主窗口收不到 keydown，
      // 因此必须在主进程拦截后转发给宿主；判定与宿主共用，保证两边按同一个键结果一致。
      const tabShortcut = input.isAutoRepeat ? null : matchTabShortcut(input, process.platform === "darwin");
      let action: Extract<BrowserGuestEvent, { type: "shortcut" }>["action"] | null = null;
      if (tabShortcut) action = tabShortcut;
      else if (command && key === "l") action = "focus-address";
      // ⌘⇧F 是宿主的「完整视图」，不当作页内查找
      else if (command && key === "f" && !input.shift) action = "find";
      else if (command && key === "r") {
        action = input.shift ? "reload-ignoring-cache" : "reload";
      } else if ((input.alt && key === "arrowleft") || (command && key === "[")) action = "back";
      else if ((input.alt && key === "arrowright") || (command && key === "]")) action = "forward";
      if (!action || host.isDestroyed()) return;
      event.preventDefault();
      const payload: BrowserGuestEvent = {
        type: "shortcut",
        guestWebContentsId: guest.id,
        action,
      };
      emit(host, browserGuestIpc.guestEvent, payload);
    });

    const guardNavigation = (event: Electron.Event, url: string) => {
      if (!isAllowedNavigationUrl(url)) {
        event.preventDefault();
        console.warn("[BrowserGuest] 已阻止不受支持的页面跳转", {
          protocol: (() => {
            try {
              return new URL(url).protocol;
            } catch {
              return "invalid";
            }
          })(),
        });
      }
    };
    guest.on("will-navigate", guardNavigation);
    guest.on("will-redirect", guardNavigation);
    guest.on("did-navigate", () => this.dropBlankRootEntry(guest));
    guest.on("input-event", (_event, inputEvent) => {
      if (isUserActivationInputType(inputEvent.type)) {
        this.restoringGuestIds.delete(guest.id);
      }
    });

    /**
     * 网页用 beforeunload 拦截离开时，由宿主弹确认框。
     *
     * Electron 自己不弹（Chromium 层缺 delegate），宿主不接管的话默认行为是
     * 静默取消导航——页面走不掉又没有任何提示，用户只会以为浏览器卡死了。
     * 注意 `preventDefault()` 的语义是反的：它表示「忽略 beforeunload、放行卸载」。
     */
    guest.on("will-prevent-unload", (event) => {
      const labels = this.dialogLabels;
      // 文案还没送到就直接放行：困住用户比少一次确认严重得多
      if (!labels) {
        console.warn("[BrowserGuest] 离开确认文案尚未初始化，直接放行");
        event.preventDefault();
        return;
      }
      const window = BrowserWindow.fromWebContents(host);
      const options = {
        type: "question" as const,
        buttons: [labels.leaveConfirm, labels.leaveCancel],
        defaultId: 0,
        cancelId: 1,
        title: labels.leaveTitle,
        message: labels.leaveTitle,
        detail: labels.leaveMessage,
      };
      // 必须同步：事件对象一旦离开当前调用栈就失效，preventDefault 得当场调用
      const choice = window
        ? dialog.showMessageBoxSync(window, options)
        : dialog.showMessageBoxSync(options);
      if (choice === 0) event.preventDefault();
    });
    guest.on("did-fail-load", (_event, errorCode, errorDescription, validatedUrl, isMainFrame) => {
      if (!isMainFrame || errorCode === -3) return;
      console.warn("[BrowserGuest] 页面加载失败", {
        guestId: guest.id,
        errorCode,
        errorDescription,
        origin: (() => {
          try {
            return new URL(validatedUrl).origin;
          } catch {
            return "invalid";
          }
        })(),
      });
    });
    guest.on("render-process-gone", (_event, details) => {
      console.error("[BrowserGuest] 网页渲染进程退出", {
        guestId: guest.id,
        reason: details.reason,
        exitCode: details.exitCode,
      });
    });
    // Chromium 的挂起监测：只有真实用户输入迟迟得不到处理时才触发（实测约 16～17 秒），
    // Agent 经调试通道发的输入不会触发。宿主收到后移除卡死页面、显示错误页，
    // 与 Codex 内置浏览器页面卡死后换成错误页的做法一致
    guest.on("unresponsive", () => {
      console.warn("[BrowserGuest] 网页无响应", { guestId: guest.id });
      if (host.isDestroyed()) return;
      const payload: BrowserGuestEvent = { type: "page-unresponsive", guestWebContentsId: guest.id };
      emit(host, browserGuestIpc.guestEvent, payload);
    });
    guest.once("destroyed", () => {
      this.downloadManager.unregisterGuest(guest.id);
      this.attachedGuestIds.delete(guest.id);
      this.tabIdByGuestId.delete(guest.id);
      this.hostByGuestId.delete(guest.id);
      this.restoringGuestIds.delete(guest.id);
      console.info("[BrowserGuest] Guest 已销毁", { guestId: guest.id });
    });
    console.info("[BrowserGuest] Guest 已附加安全策略", { guestId: guest.id });
  }

  private sendOpenUrl(
    host: WebContents,
    guestWebContentsId: number,
    url: string,
    activate: boolean,
  ): void {
    if (host.isDestroyed()) return;
    const payload: BrowserGuestEvent = {
      type: "open-url",
      guestWebContentsId,
      url,
      activate,
    };
    emit(host, browserGuestIpc.guestEvent, payload);
  }
}

import type { IpcMainInvokeEvent } from "electron";
import { browserGuestIpc } from "@shared/ipc/browser-guest";
import { BrowserOnlineSuggestions } from "../browser/browser-online-suggestions.js";
import { getPreferencesStore } from "./preferences.ipc.js";
import {
  getBrowserGuestManager,
} from "../browser/browser-runtime.js";
import type { BrowserGuestManager } from "../browser/browser-guest-manager.js";
import { handle } from "./handle";

export function registerBrowserGuestIpc(
  customManager?: BrowserGuestManager,
  customOnline?: BrowserOnlineSuggestions,
): void {
  const manager = customManager ?? getBrowserGuestManager();
  const online = customOnline ?? new BrowserOnlineSuggestions(undefined, () => getPreferencesStore().get<boolean>("browser:online-suggestions", false) === true);
  const watchedHosts = new Set<number>();
  function requestOwner(event: IpcMainInvokeEvent, payload: unknown): string | null {
    // 新网络能力仅供宿主主框架使用；Guest 与子框架不能借 IPC 发起联想请求。
    if (event.sender.getType() !== "window" || event.senderFrame !== event.sender.mainFrame) return null;
    const tabId = payload && typeof payload === "object" ? (payload as { tabId?: unknown }).tabId : null;
    if (typeof tabId !== "string" || !tabId || tabId.length > 128) return null;
    if (!watchedHosts.has(event.sender.id)) {
      const id = event.sender.id;
      watchedHosts.add(id);
      event.sender.once("destroyed", () => { online.cancelHost(id); watchedHosts.delete(id); });
    }
    return `${event.sender.id}:${tabId}`;
  }
  handle(browserGuestIpc.suggestionsQuery, async (payload, event) => {
    const owner = requestOwner(event, payload);
    return owner ? await online.query(owner, payload) : { status: "disabled", queries: [] };
  });
  handle(browserGuestIpc.suggestionsCancel, (payload, event) => {
    const owner = requestOwner(event, payload);
    if (owner) online.cancel(owner);
  });
  handle(browserGuestIpc.suggestionsClear, (_payload, event) => {
    if (event.sender.getType() === "window" && event.senderFrame === event.sender.mainFrame) online.clear();
  });
  handle(browserGuestIpc.guestConfig, () => manager.getConfig());
  // 载荷类型只是约定，值仍来自渲染进程：各方法按 unknown 逐字段复核。
  handle(browserGuestIpc.setContextMenuLabels, (payload) => manager.setContextMenuLabels(payload));
  handle(browserGuestIpc.setDialogLabels, (payload) => manager.setDialogLabels(payload));
  handle(browserGuestIpc.visitRecord, (payload) => manager.recordBrowserVisit(payload));
  handle(browserGuestIpc.visitAnnotate, (payload) => manager.annotateBrowserVisit(payload));
  handle(browserGuestIpc.visitList, (payload) => manager.listBrowserVisits(payload?.query));
  handle(browserGuestIpc.visitClear, () => {
    manager.clearBrowserVisits();
    online.clear();
  });
  handle(browserGuestIpc.visitSearch, (payload) => (
    manager.searchBrowserVisits(payload?.query, payload?.limit, payload?.recent === true)
  ));
  handle(browserGuestIpc.visitRemove, (payload) => {
    // 两种形状二选一：给了字符串 query 就删搜索词，否则按 urls 删地址（逐条复核在 manager 里）
    const { urls, query } = (payload ?? {}) as { urls?: unknown; query?: unknown };
    const removed = typeof query === "string"
      ? manager.removeBrowserSearchQuery(query)
      : manager.removeBrowserVisits(urls);
    online.clear();
    return removed;
  });
  handle(browserGuestIpc.downloadAction, async (payload, event) => (
    await manager.handleDownloadAction(event.sender, payload)
  ));
  handle(browserGuestIpc.downloadHistory, (_payload, event) => manager.getDownloadHistory(event.sender));
  handle(browserGuestIpc.navigationHas, (payload) => manager.hasNavigationHistory(payload?.tabId));
  handle(browserGuestIpc.navigationSave, (payload) => (
    manager.captureNavigationHistory(payload?.tabId, payload?.webContentsId)
  ));
  // 恢复不走 IPC：只有主进程的 did-attach-webview 那一刻 Guest 还没提交任何导航，
  // 等 Renderer 拿到 webContentsId 再回调过来，restore 早已被 Chromium 拒绝。
  handle(browserGuestIpc.navigationClear, (payload) => {
    manager.clearNavigationHistory(payload?.tabId);
  });
  handle(browserGuestIpc.markUserActivated, (payload, event) => {
    if (event.sender.getType() !== "window" || event.senderFrame !== event.sender.mainFrame) {
      return false;
    }
    return manager.liftRestoredDownloadBlock(payload?.webContentsId);
  });
  // 画中画取流的画面源 id：只认 resolveManagedGuest 认可的 Guest，只收主窗口主框架的请求，校验不过返回空字符串。
  // 画面源 id 能让持有者拿到网页画面，所以 Guest 页面与子框架不能借这条通道取别的标签的画面。
  // 取流是旁路能力：校验不过、Guest 刚好销毁都回空字符串，不报失败，渲染进程据此把画中画卡片算作没画面。
  handle(browserGuestIpc.mediaSourceId, (payload, event) => {
    // 每种拒绝都记一条警告（不打出画面源 id），否则渲染进程只看到空字符串，查不出卡在哪一步。
    if (event.sender.getType() !== "window" || event.senderFrame !== event.sender.mainFrame) {
      console.warn("[BrowserGuest] 画中画取流：拒绝非主窗口主框架的请求", { senderType: event.sender.getType() });
      return "";
    }
    const webContentsId = payload && typeof payload === "object" ? (payload as { webContentsId?: unknown }).webContentsId : undefined;
    const guest = manager.resolveManagedGuest(webContentsId);
    if (!guest) {
      console.warn("[BrowserGuest] 画中画取流：不是受管的 Guest", { webContentsId });
      return "";
    }
    // 被取的 Guest 必须嵌在发请求的这个窗口里：将来有多个窗口时，一个窗口不能取另一个窗口里标签的画面。
    // 按 id 比，不比对象引用；没有宿主窗口（hostWebContents 为空）同样拒绝。
    if (guest.hostWebContents?.id !== event.sender.id) {
      console.warn("[BrowserGuest] 画中画取流：标签不在发请求的窗口里", { webContentsId });
      return "";
    }
    try {
      // 以发请求的宿主窗口为取流方：画面源 id 只在这个 webContents 里可用。
      return guest.getMediaSourceId(event.sender);
    } catch (error) {
      console.warn("[BrowserGuest] 画中画取流：取画面源 id 失败", { webContentsId, error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) });
      return "";
    }
  });
}

import { defineEvent, defineInvoke, type IpcContractGroup } from "./contract";
import type { BrowserContextMenuLabels, BrowserDialogLabels, BrowserGuestEvent } from "../browser/browser-guest-events";
import type { BrowserDownloadActionRequest, BrowserDownloadEvent, BrowserDownloadSnapshot } from "../browser/browser-download";
import type { BrowserSearchEngineId, VisitTransition } from "../browser/browser-navigation";
import type { OnlineSuggestionResult } from "../browser/browser-omnibox";
import type { VisitListItem, VisitSearchResult } from "../browser/browser-visit";

export interface BrowserGuestConfig {
  partition: string;
}

export interface BrowserSuggestionsQuery {
  /** 联想请求按「宿主窗口 + 标签」排队，同一标签的新请求会取消旧请求。 */
  tabId: string;
  query: string;
  engine: BrowserSearchEngineId;
  locale: string;
}

export interface BrowserVisitAnnotation {
  url: string;
  title?: string;
  faviconUrl?: string | null;
}

/**
 * 内置浏览器 Guest：webview 配置、右键菜单与离开确认文案、浏览历史、地址栏联想、下载与导航栈持久化。
 *
 * 载荷都来自渲染进程，主进程在 BrowserGuestManager / BrowserOnlineSuggestions 里逐字段复核，
 * 校验失败返回 false / 0 / 空结果而不是报错——这些都是旁路能力，失败不能打断浏览。
 */
export const browserGuestIpc = {
  suggestionsQuery: defineInvoke<BrowserSuggestionsQuery, OnlineSuggestionResult>("ftai_browser_suggestions_query"),
  suggestionsCancel: defineInvoke<{ tabId: string }>("ftai_browser_suggestions_cancel"),
  /** 关闭联想开关或清理数据时丢掉进行中的请求与缓存。 */
  suggestionsClear: defineInvoke("ftai_browser_suggestions_clear"),
  guestConfig: defineInvoke<void, BrowserGuestConfig>("ftai_browser_guest_config"),
  /** 返回文案是否通过校验；不通过时主进程保留上一组文案。 */
  setContextMenuLabels: defineInvoke<BrowserContextMenuLabels, boolean>("ftai_browser_context_menu_set_labels"),
  setDialogLabels: defineInvoke<BrowserDialogLabels, boolean>("ftai_browser_dialog_set_labels"),
  visitRecord: defineInvoke<{ url: string; transition: VisitTransition }, boolean>("ftai_browser_visit_record"),
  visitAnnotate: defineInvoke<BrowserVisitAnnotation, boolean>("ftai_browser_visit_annotate"),
  visitList: defineInvoke<{ query?: string }, VisitListItem[]>("ftai_browser_visit_list"),
  visitClear: defineInvoke("ftai_browser_visit_clear"),
  visitSearch: defineInvoke<{ query: string; limit?: number; recent?: boolean }, VisitSearchResult>("ftai_browser_visit_search"),
  /** 按地址批量删除，或删除反解后相同的搜索词；返回实际删掉的地址数。 */
  visitRemove: defineInvoke<{ urls: string[] } | { query: string }, number>("ftai_browser_visit_remove"),
  downloadAction: defineInvoke<BrowserDownloadActionRequest, boolean>("ftai_browser_download_action"),
  downloadHistory: defineInvoke<void, BrowserDownloadSnapshot[]>("ftai_browser_download_history"),
  navigationHas: defineInvoke<{ tabId: string }, boolean>("ftai_browser_navigation_has"),
  navigationSave: defineInvoke<{ tabId: string; webContentsId: number }, boolean>("ftai_browser_navigation_save"),
  // 恢复不走 IPC：只有主进程的 did-attach-webview 那一刻 Guest 还没提交任何导航，
  // 等渲染进程拿到 webContentsId 再回调过来，restore 早已被 Chromium 拒绝。
  navigationClear: defineInvoke<{ tabId: string }>("ftai_browser_navigation_clear"),
  /** 用户在地址栏主动导航、刷新或后退/前进时解除对应 Guest 的快照恢复下载拦截标记。 */
  markUserActivated: defineInvoke<{ webContentsId: number }, boolean>("ftai_browser_guest_mark_user_activated"),
  /**
   * 画中画取流：被控 Guest 的画面源 id（Electron 的 `webContents.getMediaSourceId(宿主 webContents)`），
   * 渲染进程拿它调 `getUserMedia`。只认受管 Guest、只收主窗口主框架发来的请求，校验不过返回空字符串。
   */
  mediaSourceId: defineInvoke<{ webContentsId: number }, string>("ftai_browser_media_source_id"),
  /** Guest 发给宿主的事件（打开链接、快捷键、Agent 光标、页面无响应），宿主按不可信数据再解析一遍。 */
  guestEvent: defineEvent<BrowserGuestEvent>("ftai_browser_guest_event"),
  downloadEvent: defineEvent<BrowserDownloadEvent>("ftai_browser_download_event"),
} as const satisfies IpcContractGroup;

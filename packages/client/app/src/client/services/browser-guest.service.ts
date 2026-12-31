import {
  browserGuestIpc,
  type BrowserGuestConfig,
  type BrowserSuggestionsQuery,
  type BrowserVisitAnnotation,
} from "@shared/ipc/browser-guest";
import type { BrowserContextMenuLabels, BrowserDialogLabels, BrowserGuestEvent } from "@shared/browser/browser-guest-events";
import type { BrowserDownloadActionRequest, BrowserDownloadEvent, BrowserDownloadSnapshot } from "@shared/browser/browser-download";
import type { VisitTransition } from "@shared/browser/browser-navigation";
import type { OnlineSuggestionResult } from "@shared/browser/browser-omnibox";
import type { VisitListItem, VisitSearchResult } from "@shared/browser/browser-visit";
import { HIDDEN_ENTRY_SIZE } from "@/lib/browser/browser-entry-placement";
import { call, subscribe, type UnlistenFn } from "@/lib/ipc";

/** 画中画取流的帧率上限：按观感定，卡片只是预览。 */
const AGENT_VIEW_MAX_FRAME_RATE = 30;

/**
 * 内置浏览器 Guest 的宿主能力：webview 配置、右键菜单与离开确认文案、浏览历史、地址栏联想、
 * 下载与导航栈持久化。
 *
 * 这些都是旁路能力，主进程校验失败返回 false / 0 / 空结果而不是报错；传输失败按 call 抛错，
 * 是否吞掉由调用方决定（多数调用方静默降级，不能打断浏览）。
 */

/** 只取错误名与说明，供警告日志用。 */
function describeError(error: unknown): { name: string; message: string } {
  return error instanceof Error ? { name: error.name, message: error.message } : { name: typeof error, message: String(error) };
}

export const browserGuestService = {
  getGuestConfig(): Promise<BrowserGuestConfig> {
    return call(browserGuestIpc.guestConfig);
  },

  /** 返回文案是否通过校验；不通过时主进程保留上一组文案。 */
  setContextMenuLabels(labels: BrowserContextMenuLabels): Promise<boolean> {
    return call(browserGuestIpc.setContextMenuLabels, labels);
  },

  setDialogLabels(labels: BrowserDialogLabels): Promise<boolean> {
    return call(browserGuestIpc.setDialogLabels, labels);
  },

  /** 联想请求按「宿主窗口 + 标签」排队，同一标签的新请求会取消旧请求。 */
  querySuggestions(query: BrowserSuggestionsQuery): Promise<OnlineSuggestionResult> {
    return call(browserGuestIpc.suggestionsQuery, query);
  },

  cancelSuggestions(tabId: string): Promise<void> {
    return call(browserGuestIpc.suggestionsCancel, { tabId });
  },

  /** 关闭联想开关或清理数据时丢掉进行中的请求与缓存。 */
  clearSuggestions(): Promise<void> {
    return call(browserGuestIpc.suggestionsClear);
  },

  recordVisit(url: string, transition: VisitTransition): Promise<boolean> {
    return call(browserGuestIpc.visitRecord, { url, transition });
  },

  annotateVisit(annotation: BrowserVisitAnnotation): Promise<boolean> {
    return call(browserGuestIpc.visitAnnotate, annotation);
  },

  listVisits(query?: string): Promise<VisitListItem[]> {
    return call(browserGuestIpc.visitList, { query });
  },

  searchVisits(request: { query: string; limit?: number; recent?: boolean }): Promise<VisitSearchResult> {
    return call(browserGuestIpc.visitSearch, request);
  },

  /** 按地址批量删除，或删除反解后相同的搜索词；返回实际删掉的地址数。 */
  removeVisits(target: { urls: string[] } | { query: string }): Promise<number> {
    return call(browserGuestIpc.visitRemove, target);
  },

  clearVisits(): Promise<void> {
    return call(browserGuestIpc.visitClear);
  },

  getDownloadHistory(): Promise<BrowserDownloadSnapshot[]> {
    return call(browserGuestIpc.downloadHistory);
  },

  performDownloadAction(request: BrowserDownloadActionRequest): Promise<boolean> {
    return call(browserGuestIpc.downloadAction, request);
  },

  hasNavigationHistory(tabId: string): Promise<boolean> {
    return call(browserGuestIpc.navigationHas, { tabId });
  },

  saveNavigationHistory(tabId: string, webContentsId: number): Promise<boolean> {
    return call(browserGuestIpc.navigationSave, { tabId, webContentsId });
  },

  /** 标签真正关闭或会话被删除时清掉按 tabId 持久化的导航栈。 */
  clearNavigationHistory(tabId: string): Promise<void> {
    return call(browserGuestIpc.navigationClear, { tabId });
  },

  /** 用户主动通过地址栏/工具栏导航后通知主进程解除该 Guest 的快照恢复下载拦截。 */
  markUserActivated(webContentsId: number): Promise<boolean> {
    return call(browserGuestIpc.markUserActivated, { webContentsId });
  },

  /** 画中画取流：被控 Guest 的画面源 id；主进程校验不过返回空字符串。 */
  mediaSourceId(webContentsId: number): Promise<string> {
    return call(browserGuestIpc.mediaSourceId, { webContentsId });
  },

  /**
   * 画中画取流：用画面源 id 经 `getUserMedia`（`chromeMediaSource: 'tab'`）拿被控标签的视频流。
   * 拿不到画面源 id（空字符串、调用失败）或 `getUserMedia` 失败时返回 null，不抛错——取流是旁路能力，不能影响模型这一轮。
   */
  async openStream(webContentsId: number): Promise<MediaStream | null> {
    // 每一步失败都只记一条警告（哪一步、错误名），不打出画面源 id：它能拿到网页画面。
    // 用 console.warn 而不是 lib/logger：落到的地方相同，渲染进程的 console 由 installFrontendLogging 转发进应用日志（lib/logger.ts）。
    let sourceId: string;
    try {
      sourceId = await browserGuestService.mediaSourceId(webContentsId);
    } catch (error) {
      console.warn("[browser-guest] agent view: media source id request failed", { webContentsId, error: describeError(error) });
      return null;
    }
    if (!sourceId) {
      console.warn("[browser-guest] agent view: main process returned no media source id", { webContentsId });
      return null;
    }
    const media = typeof navigator === "undefined" ? undefined : navigator.mediaDevices;
    if (typeof media?.getUserMedia !== "function") {
      console.warn("[browser-guest] agent view: getUserMedia is unavailable", { webContentsId });
      return null;
    }
    // Electron 取网页画面只认 Chromium 的旧式 mandatory 约束，且只能在取流时给：对已开的流再 applyConstraints 只是把原来的帧再缩一次。
    // 尺寸上限取 HIDDEN_ENTRY_SIZE（16:9）：Chromium 按约束出固定尺寸的帧，网页按原比例缩进去、四周补黑边，卡片用 cover 裁掉。
    // 不给尺寸时按 3840×2160 出帧，三张卡片同时取流太重。
    const constraints = {
      audio: false,
      video: { mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: sourceId, maxFrameRate: AGENT_VIEW_MAX_FRAME_RATE, maxWidth: HIDDEN_ENTRY_SIZE.width, maxHeight: HIDDEN_ENTRY_SIZE.height } },
    } as unknown as MediaStreamConstraints;
    try {
      return await media.getUserMedia(constraints);
    } catch (error) {
      console.warn("[browser-guest] agent view: getUserMedia failed", { webContentsId, error: describeError(error) });
      return null;
    }
  },

  /** Guest 发给宿主的事件（打开链接、快捷键、Agent 光标、页面无响应），宿主须按不可信数据再解析一遍。 */
  onGuestEvent(handler: (event: BrowserGuestEvent) => void): UnlistenFn {
    return subscribe(browserGuestIpc.guestEvent, handler);
  },

  /** 下载事件同样来自跨进程推送，订阅方须逐条复核。 */
  onDownloadEvent(handler: (event: BrowserDownloadEvent) => void): UnlistenFn {
    return subscribe(browserGuestIpc.downloadEvent, handler);
  },
};

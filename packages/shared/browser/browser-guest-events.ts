import { BROWSER_BLANK_URL, isAllowedBrowserTabUrl, isAllowedBrowserUrl } from "./browser-navigation";
import { isBrowserTabId } from "./browser-schema";
import type { TabShortcut } from "../tab-shortcuts";

export interface BrowserContextMenuLabels {
  back: string;
  forward: string;
  reload: string;
  openLink: string;
  openLinkNew: string;
  openLinkBackground: string;
  openLinkExternal: string;
  copyLink: string;
  cut: string;
  copy: string;
  paste: string;
  selectAll: string;
  copyPageUrl: string;
  openExternal: string;
}

/**
 * 「确认离开此页面」对话框的文案。
 *
 * 单独成一组而不是塞进右键菜单文案：它不是菜单，混在一起会让类型名骗人。
 * Electron 不会自己弹 beforeunload 确认框（Chromium 层缺 delegate），
 * 宿主不接管的话导航会被静默取消——用户会以为浏览器卡死了。
 */
export interface BrowserDialogLabels {
  leaveTitle: string;
  leaveMessage: string;
  leaveConfirm: string;
  leaveCancel: string;
}

export type BrowserGuestEvent =
  | {
      type: "open-url";
      guestWebContentsId: number;
      url: string;
      activate: boolean;
    }
  | {
      type: "shortcut";
      guestWebContentsId: number;
      action: TabShortcut | "focus-address" | "find" | "reload" | "reload-ignoring-cache" | "back" | "forward";
    }
  | {
      /**
       * Agent 指针位置：主进程在派发鼠标事件前后发出，渲染进程据此在 webview 之上画光标。
       * 坐标与 CDP `Input.dispatchMouseEvent` 相同，是 Guest 视口内的 CSS 像素。
       */
      type: "agent-pointer";
      guestWebContentsId: number;
      x: number;
      y: number;
      /** move：光标飞到该点；click：已在该点按下，播放点击反馈。 */
      phase: "move" | "click";
    }
  | {
      /** Guest 渲染进程无响应（Chromium 挂起监测触发），宿主据此移除卡死页面并显示错误页。 */
      type: "page-unresponsive";
      guestWebContentsId: number;
    }
  | {
      /**
       * 内置整页截图临时撑大 webview（参考 Codex 的做法）。
       * size 是要撑到的整页 CSS 尺寸，渲染进程把 webview 撑到它与窗口两者中较小的、容器透明；
       * 截完推 size: null 复原。webview 超出宿主窗口会截出平铺重复的错图，所以由渲染进程按窗口封顶。
       */
      type: "agent-capture-surface";
      guestWebContentsId: number;
      size: { width: number; height: number } | null;
    }
  | {
      /**
       * Guest 的某次导航触发了下载（或快照恢复自动触发的无手势下载被主进程拦截）。
       * 主进程同步回报触发下载的起始地址（含重定向链首项）、Guest 当前真实已提交页面与活跃下载 ID；
       * 带上 `tabId` 是因为首次导航直接转为下载时 `dom-ready` 不会触发，渲染进程可能尚未拿到 `webContentsId`。
       */
      type: "download-navigation";
      guestWebContentsId: number;
      tabId: string | null;
      downloadUrl: string | null;
      committedUrl: string | null;
      committedTitle: string | null;
      activeDownloadId: string | null;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isPositiveNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isGuestId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** 主进程事件也按不可信 IPC 处理，避免畸形或旧版本事件污染 Browser 状态。 */
export function parseBrowserGuestEvent(value: unknown): BrowserGuestEvent | null {
  if (!isRecord(value) || !isGuestId(value.guestWebContentsId)) return null;
  if (value.type === "open-url") {
    if (typeof value.url !== "string" || !isAllowedBrowserUrl(value.url)) return null;
    if (typeof value.activate !== "boolean") return null;
    return {
      type: value.type,
      guestWebContentsId: value.guestWebContentsId,
      url: value.url,
      activate: value.activate,
    };
  }
  if (value.type === "shortcut") {
    const actions = new Set([
      "new-tab",
      "reopen-closed-tab",
      "previous-tab",
      "next-tab",
      "close-other-tabs",
      "focus-address",
      "find",
      "reload",
      "reload-ignoring-cache",
      "back",
      "forward",
    ]);
    if (typeof value.action !== "string" || !actions.has(value.action)) return null;
    return {
      type: value.type,
      guestWebContentsId: value.guestWebContentsId,
      action: value.action as Extract<BrowserGuestEvent, { type: "shortcut" }>["action"],
    };
  }
  if (value.type === "agent-pointer") {
    if (!Number.isFinite(value.x) || !Number.isFinite(value.y)) return null;
    if (value.phase !== "move" && value.phase !== "click") return null;
    return {
      type: value.type,
      guestWebContentsId: value.guestWebContentsId,
      x: value.x as number,
      y: value.y as number,
      phase: value.phase,
    };
  }
  if (value.type === "page-unresponsive") {
    return { type: value.type, guestWebContentsId: value.guestWebContentsId };
  }
  if (value.type === "agent-capture-surface") {
    // size 必须显式给出：null 表示复原，缺字段说明是坏数据，不能当成复原或撑大
    if (!("size" in value)) return null;
    if (value.size === null) return { type: value.type, guestWebContentsId: value.guestWebContentsId, size: null };
    const size = value.size;
    if (!isRecord(size) || !isPositiveNumber(size.width) || !isPositiveNumber(size.height)) return null;
    return {
      type: value.type,
      guestWebContentsId: value.guestWebContentsId,
      size: { width: size.width, height: size.height },
    };
  }
  if (value.type === "download-navigation") {
    const tabId = value.tabId;
    if (tabId !== null && !isBrowserTabId(tabId)) return null;
    const downloadUrl = value.downloadUrl;
    if (
      downloadUrl !== null
      && (typeof downloadUrl !== "string"
        || downloadUrl.length > 8192
        || downloadUrl === BROWSER_BLANK_URL
        || !isAllowedBrowserTabUrl(downloadUrl))
    ) return null;
    const committedUrl = value.committedUrl;
    if (
      committedUrl !== null
      && (typeof committedUrl !== "string"
        || committedUrl === BROWSER_BLANK_URL
        || !isAllowedBrowserTabUrl(committedUrl))
    ) return null;
    const committedTitle = value.committedTitle;
    if (
      committedTitle !== null
      && (typeof committedTitle !== "string" || committedTitle.length > 4096)
    ) return null;
    if (committedUrl === null && committedTitle !== null) return null;
    const activeDownloadId = value.activeDownloadId;
    if (
      activeDownloadId !== null
      && (typeof activeDownloadId !== "string"
        || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(activeDownloadId))
    ) return null;
    return {
      type: value.type,
      guestWebContentsId: value.guestWebContentsId,
      tabId,
      downloadUrl,
      committedUrl,
      committedTitle,
      activeDownloadId,
    };
  }
  return null;
}

const CONTEXT_MENU_LABEL_KEYS = [
  "back",
  "forward",
  "reload",
  "openLink",
  "openLinkNew",
  "openLinkBackground",
  "openLinkExternal",
  "copyLink",
  "cut",
  "copy",
  "paste",
  "selectAll",
  "copyPageUrl",
  "openExternal",
] as const satisfies readonly (keyof BrowserContextMenuLabels)[];

const DIALOG_LABEL_KEYS = [
  "leaveTitle",
  "leaveMessage",
  "leaveConfirm",
  "leaveCancel",
] as const satisfies readonly (keyof BrowserDialogLabels)[];

/** Renderer 仅提供当前语言文案；主进程拒绝空值和超长文本，菜单结构与行为不由 IPC 决定。 */
export function parseBrowserContextMenuLabels(value: unknown): BrowserContextMenuLabels | null {
  if (!isRecord(value)) return null;
  const labels = {} as BrowserContextMenuLabels;
  for (const key of CONTEXT_MENU_LABEL_KEYS) {
    const label = value[key];
    if (typeof label !== "string" || !label.trim() || label.length > 120) return null;
    labels[key] = label;
  }
  return labels;
}

/** 与右键菜单文案同样的校验口径：空值、非字符串、超长一律整组拒绝。 */
export function parseBrowserDialogLabels(value: unknown): BrowserDialogLabels | null {
  if (!isRecord(value)) return null;
  const labels = {} as BrowserDialogLabels;
  for (const key of DIALOG_LABEL_KEYS) {
    const label = value[key];
    if (typeof label !== "string" || !label.trim() || label.length > 200) return null;
    labels[key] = label;
  }
  return labels;
}

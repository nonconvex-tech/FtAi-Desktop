import { BROWSER_BLANK_URL } from "@shared/browser/browser-navigation";

export interface CommittedBrowserPage {
  url: string;
  title: string;
  faviconUrl: string | null;
}

export type BrowserDownloadNavigationOutcome =
  | { action: "close" }
  | { action: "defer-close"; downloadId: string }
  | { action: "keep"; matchedNavigation: boolean }
  | { action: "restore"; url: string; title: string; faviconUrl: string | null };

/** 比较两段导航 URL 是否指向同一目标：去掉 HTTP 请求不会携带的 hash，避免带锚点链接误判失配。 */
export function sameNavigationUrl(left: string | null | undefined, right: string | null | undefined): boolean {
  if (!left || !right) return false;
  if (left === right) return true;
  try {
    const a = new URL(left);
    const b = new URL(right);
    a.hash = "";
    b.hash = "";
    return a.href === b.href;
  } catch {
    return false;
  }
}

/**
 * 导航转为下载（或被快照恢复兜底拦截）后，决定对应标签的去留与地址栏状态：
 * - 触发下载的起始地址与当前 `tabUrl` 不一致（如慢下载到达前用户已在地址栏改输新地址，或同页点击下载链接 / blob 下载）：
 *   保持标签与当前导航不动，避免误关或打断新输入；新输入还在等加载的，由调用方接着加载。
 * - Guest 已有真实提交过的页面：保留标签；若地址栏曾被乐观改写为下载地址，则还原回当前真实页面。
 * - Guest 尚未提交真实页面、但标签原本是用户打开的空白新标签页：还原回新标签页，不留下载 URL。
 * - Guest 尚未提交真实页面且标签是为下载链接直接新开（或存量快照恢复）：
 *   - 若它是当前会话里唯一的网页标签（同样在等下载结束的占位标签不算）且下载正在进行中：暂缓到下载终态再关闭，让用户能在工具栏查看进度与取消；
 *   - 否则（已有其他网页标签可看下载列表，或本次下载已取消/拦截/失败）：立即关闭该空标签。
 */
export function resolveBrowserDownloadNavigation(input: {
  tabUrl: string;
  downloadUrl: string | null;
  committedUrl: string | null;
  committedTitle: string | null;
  previousCommitted: CommittedBrowserPage | null;
  activeDownloadId: string | null;
  hasOtherBrowserTab: boolean;
}): BrowserDownloadNavigationOutcome {
  if (!sameNavigationUrl(input.tabUrl, input.downloadUrl)) {
    return { action: "keep", matchedNavigation: false };
  }
  if (input.committedUrl) {
    if (sameNavigationUrl(input.tabUrl, input.committedUrl)) {
      return { action: "keep", matchedNavigation: true };
    }
    const matched = input.previousCommitted && sameNavigationUrl(input.previousCommitted.url, input.committedUrl)
      ? input.previousCommitted
      : null;
    return {
      action: "restore",
      url: input.committedUrl,
      title: input.committedTitle || matched?.title || "",
      faviconUrl: matched?.faviconUrl ?? null,
    };
  }
  if (input.previousCommitted?.url === BROWSER_BLANK_URL) {
    if (input.tabUrl === BROWSER_BLANK_URL) {
      return { action: "keep", matchedNavigation: true };
    }
    return {
      action: "restore",
      url: BROWSER_BLANK_URL,
      title: "",
      faviconUrl: null,
    };
  }
  if (input.activeDownloadId && !input.hasOtherBrowserTab) {
    return { action: "defer-close", downloadId: input.activeDownloadId };
  }
  return { action: "close" };
}

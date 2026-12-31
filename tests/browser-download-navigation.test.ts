import { describe, expect, it } from "vitest";
import { BROWSER_BLANK_URL } from "@shared/browser/browser-navigation";
import {
  resolveBrowserDownloadNavigation,
  sameNavigationUrl,
} from "@/lib/browser/browser-download-navigation";

const DOWNLOAD_URL = "https://example.com/files/report.csv";
const PAGE_URL = "https://example.com/reports/";
const NEW_URL = "https://example.org/docs";
const DOWNLOAD_ID = "3f0d2f3a-2e58-4b87-9f0e-0eac930b4a60";

describe("resolveBrowserDownloadNavigation", () => {
  it("忽略 URL 锚点差异判断是否同一次导航", () => {
    expect(sameNavigationUrl(`${DOWNLOAD_URL}#top`, DOWNLOAD_URL)).toBe(true);
    expect(sameNavigationUrl(DOWNLOAD_URL, NEW_URL)).toBe(false);
    expect(sameNavigationUrl(DOWNLOAD_URL, null)).toBe(false);
  });

  it("存在其他网页标签或下载未启动时，新开的未提交下载标签立即关闭", () => {
    expect(resolveBrowserDownloadNavigation({
      tabUrl: DOWNLOAD_URL,
      downloadUrl: DOWNLOAD_URL,
      committedUrl: null,
      committedTitle: null,
      previousCommitted: null,
      activeDownloadId: null,
      hasOtherBrowserTab: false,
    })).toEqual({ action: "close" });

    expect(resolveBrowserDownloadNavigation({
      tabUrl: DOWNLOAD_URL,
      downloadUrl: DOWNLOAD_URL,
      committedUrl: null,
      committedTitle: null,
      previousCommitted: null,
      activeDownloadId: DOWNLOAD_ID,
      hasOtherBrowserTab: true,
    })).toEqual({ action: "close" });
  });

  it("会话内唯一网页标签且下载正在进行中时，暂缓至下载终态再关闭", () => {
    expect(resolveBrowserDownloadNavigation({
      tabUrl: DOWNLOAD_URL,
      downloadUrl: DOWNLOAD_URL,
      committedUrl: null,
      committedTitle: null,
      previousCommitted: null,
      activeDownloadId: DOWNLOAD_ID,
      hasOtherBrowserTab: false,
    })).toEqual({ action: "defer-close", downloadId: DOWNLOAD_ID });
  });

  it("慢下载到达前用户已改输新地址时，保持标签与新导航不受影响", () => {
    expect(resolveBrowserDownloadNavigation({
      tabUrl: NEW_URL,
      downloadUrl: DOWNLOAD_URL,
      committedUrl: null,
      committedTitle: null,
      previousCommitted: null,
      activeDownloadId: DOWNLOAD_ID,
      hasOtherBrowserTab: false,
    })).toEqual({ action: "keep", matchedNavigation: false });
  });

  it("在空白新标签页地址栏输入下载链接时，还原回空白新标签页", () => {
    expect(resolveBrowserDownloadNavigation({
      tabUrl: DOWNLOAD_URL,
      downloadUrl: DOWNLOAD_URL,
      committedUrl: null,
      committedTitle: null,
      previousCommitted: { url: BROWSER_BLANK_URL, title: "", faviconUrl: null },
      activeDownloadId: DOWNLOAD_ID,
      hasOtherBrowserTab: false,
    })).toEqual({
      action: "restore",
      url: BROWSER_BLANK_URL,
      title: "",
      faviconUrl: null,
    });
  });

  it("在已有网页上通过地址栏输入下载链接时，还原当前已提交页面与图标", () => {
    expect(resolveBrowserDownloadNavigation({
      tabUrl: DOWNLOAD_URL,
      downloadUrl: DOWNLOAD_URL,
      committedUrl: PAGE_URL,
      committedTitle: "Reports",
      previousCommitted: {
        url: PAGE_URL,
        title: "Old Title",
        faviconUrl: "https://example.com/favicon.ico",
      },
      activeDownloadId: DOWNLOAD_ID,
      hasOtherBrowserTab: false,
    })).toEqual({
      action: "restore",
      url: PAGE_URL,
      title: "Reports",
      faviconUrl: "https://example.com/favicon.ico",
    });
  });

  it("已有网页内点击同页下载链接或 blob 下载时保持不动", () => {
    expect(resolveBrowserDownloadNavigation({
      tabUrl: PAGE_URL,
      downloadUrl: DOWNLOAD_URL,
      committedUrl: PAGE_URL,
      committedTitle: "Reports",
      previousCommitted: {
        url: PAGE_URL,
        title: "Reports",
        faviconUrl: "https://example.com/favicon.ico",
      },
      activeDownloadId: DOWNLOAD_ID,
      hasOtherBrowserTab: false,
    })).toEqual({ action: "keep", matchedNavigation: false });

    expect(resolveBrowserDownloadNavigation({
      tabUrl: PAGE_URL,
      downloadUrl: null,
      committedUrl: PAGE_URL,
      committedTitle: "Reports",
      previousCommitted: {
        url: PAGE_URL,
        title: "Reports",
        faviconUrl: "https://example.com/favicon.ico",
      },
      activeDownloadId: DOWNLOAD_ID,
      hasOtherBrowserTab: false,
    })).toEqual({ action: "keep", matchedNavigation: false });
  });

  it("meta refresh 触发下载且起始页已提交时保持该页面不误关", () => {
    expect(resolveBrowserDownloadNavigation({
      tabUrl: PAGE_URL,
      downloadUrl: PAGE_URL,
      committedUrl: PAGE_URL,
      committedTitle: "Reports",
      previousCommitted: {
        url: PAGE_URL,
        title: "Reports",
        faviconUrl: null,
      },
      activeDownloadId: null,
      hasOtherBrowserTab: false,
    })).toEqual({ action: "keep", matchedNavigation: true });
  });
});

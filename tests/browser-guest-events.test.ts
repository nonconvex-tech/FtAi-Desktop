import { describe, expect, it } from "vitest";
import {
  parseBrowserContextMenuLabels,
  parseBrowserGuestEvent,
} from "@shared/browser/browser-guest-events";

describe("Browser Guest event parser", () => {
  it("接受绑定 Guest 身份的开页和快捷键事件", () => {
    expect(parseBrowserGuestEvent({
      type: "open-url",
      guestWebContentsId: 7,
      url: "https://example.com/",
      activate: false,
    })).toMatchObject({ type: "open-url", guestWebContentsId: 7, activate: false });
    expect(parseBrowserGuestEvent({
      type: "shortcut",
      guestWebContentsId: 7,
      action: "new-tab",
    })).toMatchObject({ type: "shortcut", action: "new-tab" });
  });

  it("Agent 光标事件要求有限坐标与已知阶段", () => {
    expect(parseBrowserGuestEvent({
      type: "agent-pointer",
      guestWebContentsId: 7,
      x: 120.5,
      y: 42,
      phase: "click",
    })).toEqual({ type: "agent-pointer", guestWebContentsId: 7, x: 120.5, y: 42, phase: "click" });
    expect(parseBrowserGuestEvent({
      type: "agent-pointer",
      guestWebContentsId: 7,
      x: Number.NaN,
      y: 42,
      phase: "move",
    })).toBeNull();
    expect(parseBrowserGuestEvent({
      type: "agent-pointer",
      guestWebContentsId: 7,
      x: 1,
      y: 2,
      phase: "hover",
    })).toBeNull();
  });

  it("页面无响应事件只带 Guest 身份，身份无效时拒绝", () => {
    expect(parseBrowserGuestEvent({ type: "page-unresponsive", guestWebContentsId: 7 }))
      .toEqual({ type: "page-unresponsive", guestWebContentsId: 7 });
    expect(parseBrowserGuestEvent({ type: "page-unresponsive", guestWebContentsId: 0 })).toBeNull();
    expect(parseBrowserGuestEvent({ type: "page-unresponsive" })).toBeNull();
  });

  it("下载导航事件校验 tabId、downloadUrl、activeDownloadId 与已提交页面地址", () => {
    const validDownloadId = "3f0d2f3a-2e58-4b87-9f0e-0eac930b4a60";
    expect(parseBrowserGuestEvent({
      type: "download-navigation",
      guestWebContentsId: 7,
      tabId: "browser:abc123",
      downloadUrl: "https://example.com/report.csv",
      committedUrl: null,
      committedTitle: null,
      activeDownloadId: validDownloadId,
    })).toEqual({
      type: "download-navigation",
      guestWebContentsId: 7,
      tabId: "browser:abc123",
      downloadUrl: "https://example.com/report.csv",
      committedUrl: null,
      committedTitle: null,
      activeDownloadId: validDownloadId,
    });
    expect(parseBrowserGuestEvent({
      type: "download-navigation",
      guestWebContentsId: 7,
      tabId: null,
      downloadUrl: null,
      committedUrl: "https://example.com/reports/",
      committedTitle: "Reports",
      activeDownloadId: null,
    })).toEqual({
      type: "download-navigation",
      guestWebContentsId: 7,
      tabId: null,
      downloadUrl: null,
      committedUrl: "https://example.com/reports/",
      committedTitle: "Reports",
      activeDownloadId: null,
    });
    expect(parseBrowserGuestEvent({
      type: "download-navigation",
      guestWebContentsId: 7,
      tabId: "browser:abc123",
      downloadUrl: "file:///tmp/report.csv",
      committedUrl: "file:///tmp/report.html",
      committedTitle: "Report",
      activeDownloadId: null,
    })).toMatchObject({ committedUrl: "file:///tmp/report.html", downloadUrl: "file:///tmp/report.csv" });

    expect(parseBrowserGuestEvent({
      type: "download-navigation",
      guestWebContentsId: 7,
      tabId: "invalid-tab",
      downloadUrl: null,
      committedUrl: null,
      committedTitle: null,
      activeDownloadId: null,
    })).toBeNull();
    expect(parseBrowserGuestEvent({
      type: "download-navigation",
      guestWebContentsId: 7,
      tabId: "browser:abc123",
      downloadUrl: "javascript:alert(1)",
      committedUrl: null,
      committedTitle: null,
      activeDownloadId: null,
    })).toBeNull();
    expect(parseBrowserGuestEvent({
      type: "download-navigation",
      guestWebContentsId: 7,
      tabId: "browser:abc123",
      downloadUrl: null,
      committedUrl: "about:blank",
      committedTitle: "",
      activeDownloadId: null,
    })).toBeNull();
    expect(parseBrowserGuestEvent({
      type: "download-navigation",
      guestWebContentsId: 7,
      tabId: "browser:abc123",
      downloadUrl: null,
      committedUrl: "javascript:alert(1)",
      committedTitle: "",
      activeDownloadId: null,
    })).toBeNull();
    expect(parseBrowserGuestEvent({
      type: "download-navigation",
      guestWebContentsId: 7,
      tabId: "browser:abc123",
      downloadUrl: null,
      committedUrl: null,
      committedTitle: "orphan title",
      activeDownloadId: null,
    })).toBeNull();
    expect(parseBrowserGuestEvent({
      type: "download-navigation",
      guestWebContentsId: 7,
      tabId: "browser:abc123",
      downloadUrl: null,
      committedUrl: null,
      committedTitle: null,
      activeDownloadId: "not-a-uuid",
    })).toBeNull();
  });

  it("右键菜单文案必须完整、非空且有长度上限", () => {
    const valid = {
      back: "后退",
      forward: "前进",
      reload: "重新加载",
      openLink: "打开链接",
      openLinkNew: "在新标签页中打开链接",
      openLinkBackground: "在后台标签页中打开链接",
      openLinkExternal: "在默认浏览器中打开链接",
      copyLink: "复制链接",
      cut: "剪切",
      copy: "复制",
      paste: "粘贴",
      selectAll: "全选",
      copyPageUrl: "复制网页地址",
      openExternal: "在默认浏览器中打开",
    };
    expect(parseBrowserContextMenuLabels(valid)).toEqual(valid);
    expect(parseBrowserContextMenuLabels({ ...valid, reload: "" })).toBeNull();
    expect(parseBrowserContextMenuLabels({ ...valid, copyLink: "x".repeat(121) })).toBeNull();
  });

  it("拒绝未知动作和无效 Guest 身份", () => {
    expect(parseBrowserGuestEvent({
      type: "shortcut",
      guestWebContentsId: 0,
      action: "find",
    })).toBeNull();
    expect(parseBrowserGuestEvent({
      type: "shortcut",
      guestWebContentsId: 1,
      action: "execute-script",
    })).toBeNull();
  });
});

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

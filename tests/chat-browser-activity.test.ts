import { describe, expect, it } from "vitest";
import {
  browserActivityRunning,
  browserScreenshotAttachmentUrl,
  collapseBrowserToolBlocks,
  isBrowserScreenshotSource,
} from "@/lib/chat-browser-activity";
import type { ChatBlock, ChatItem } from "@/types";

function browserCall(id: string, status: "inProgress" | "completed" | "failed" = "completed"): ChatBlock {
  return {
    type: "tool",
    item: {
      type: "dynamicToolCall",
      id,
      namespace: "ftai_browser",
      tool: "browser_click",
      arguments: {},
      status,
      contentItems: null,
      success: status === "completed",
      durationMs: null,
    } as ChatItem,
  };
}

function otherCall(id: string): ChatBlock {
  return {
    type: "tool",
    item: {
      type: "dynamicToolCall",
      id,
      namespace: "ftai_app",
      tool: "chat_create",
      arguments: {},
      status: "completed",
      contentItems: null,
      success: true,
      durationMs: null,
    } as ChatItem,
  };
}

function screenshotCall(id: string): ChatBlock {
  return {
    type: "tool",
    item: {
      type: "dynamicToolCall",
      id,
      namespace: "ftai_browser",
      tool: "browser_screenshot",
      arguments: {},
      status: "completed",
      contentItems: [{ type: "inputImage", imageUrl: "data:image/png;base64,iVBORw0KGgo=" }],
      success: true,
      durationMs: null,
    } as ChatItem,
  };
}

const text = (t: string): ChatBlock => ({ type: "text", text: t });

describe("collapseBrowserToolBlocks", () => {
  it("相邻的浏览器调用折成一组，key 取首条 id", () => {
    const out = collapseBrowserToolBlocks([
      text("a"),
      browserCall("b1"),
      browserCall("b2"),
      browserCall("b3"),
      text("z"),
    ]);
    expect(out.map((b) => b.type)).toEqual(["text", "browserActivity", "text"]);
    const group = out[1];
    if (group.type !== "browserActivity") throw new Error("expected group");
    expect(group.key).toBe("b1");
    expect(group.items.map((item) => item.id)).toEqual(["b1", "b2", "b3"]);
  });

  it("被正文或其他工具隔开的浏览器调用是两段活动", () => {
    const out = collapseBrowserToolBlocks([
      browserCall("b1"),
      text("mid"),
      browserCall("b2"),
      otherCall("o1"),
      browserCall("b3"),
    ]);
    expect(out.map((b) => (b.type === "browserActivity" ? `browser:${b.key}` : b.type))).toEqual([
      "browser:b1", "text", "browser:b2", "tool", "browser:b3",
    ]);
  });

  it("其他命名空间的动态工具不受影响", () => {
    const out = collapseBrowserToolBlocks([otherCall("o1"), otherCall("o2")]);
    expect(out.every((b) => b.type === "tool")).toBe(true);
  });

  // 截图是给用户看的画面，不是过程噪声：留在正文里单独成条，前后的连击因此断成两段。
  it("截图不并入浏览器活动组，单独留在正文", () => {
    const out = collapseBrowserToolBlocks([
      browserCall("b1"),
      screenshotCall("s1"),
      browserCall("b2"),
    ]);
    expect(out.map((b) => (b.type === "browserActivity" ? `browser:${b.key}` : b.type))).toEqual([
      "browser:b1", "tool", "browser:b2",
    ]);
  });

  it("连续截图各自成条，不互相合并", () => {
    const out = collapseBrowserToolBlocks([screenshotCall("s1"), screenshotCall("s2")]);
    expect(out.map((b) => b.type)).toEqual(["tool", "tool"]);
  });

  it("截图数据源只接受 data:image/ 与宿主截图附件地址，拒绝远程 URL", () => {
    expect(isBrowserScreenshotSource("data:image/png;base64,iVBORw0KGgo=")).toBe(true);
    expect(isBrowserScreenshotSource(browserScreenshotAttachmentUrl("s1", "sha256:abc"))).toBe(true);
    expect(isBrowserScreenshotSource("https://example.com/a.png")).toBe(false);
    expect(isBrowserScreenshotSource("ftai-attachment:missing-slash")).toBe(false);
  });

  it("任一调用进行中即视为进行中", () => {
    const [running] = collapseBrowserToolBlocks([browserCall("b1"), browserCall("b2", "inProgress")]);
    const [done] = collapseBrowserToolBlocks([browserCall("b1"), browserCall("b2", "failed")]);
    if (running.type !== "browserActivity" || done.type !== "browserActivity") throw new Error("expected groups");
    expect(browserActivityRunning(running)).toBe(true);
    expect(browserActivityRunning(done)).toBe(false);
  });
});

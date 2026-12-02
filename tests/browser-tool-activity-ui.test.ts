import { describe, expect, it } from 'vitest';
import type { ChatBlock, ChatItem } from '@/types';
import { browserOfToolCall, collapseBrowserToolBlocks, isBrowserScreenshotItem } from '@/lib/chat-browser-activity';
type ToolItem = Extract<ChatItem, { type: "dynamicToolCall" }>;
let nextId = 0;
function toolCall(tool: string, args: unknown, namespace = "ftai_browser"): ToolItem {
  nextId += 1;
  return {
    type: "dynamicToolCall", id: `call-${nextId}`, namespace, tool, arguments: args,
    status: "completed", contentItems: null, success: true, durationMs: null,
  } as ToolItem;
}
const block = (item: ChatItem): ChatBlock => ({ type: "tool", item } as ChatBlock);

const builtinOpen = () => toolCall("browser_open", { url: "https://a.example/" });
const chromeOpen = () => toolCall("browser_open", { url: "https://a.example/", browser: "chrome" });
const builtinClick = () => toolCall("browser_click", { tabId: "browser:a1b2", ref: "e1", consequence: "readonly" });
const chromeClick = () => toolCall("browser_click", { tabId: "external:instance-a:42", ref: "e1", consequence: "readonly" });
const tabs = () => toolCall("browser_tabs", {});

describe("browserOfToolCall：这次调用用的是哪个浏览器", () => {
  it("browser_open 不填 browser：内置；填 chrome：Chrome；填 builtin：内置", async () => {
    expect(browserOfToolCall(builtinOpen())).toBe("builtin");
    expect(browserOfToolCall(chromeOpen())).toBe("chrome");
    expect(browserOfToolCall(toolCall("browser_open", { url: "https://a.example/", browser: "builtin" }))).toBe("builtin");
  });

  it("其余工具看 tabId 前缀：browser: 是内置，external: 是 Chrome", async () => {
    expect(browserOfToolCall(builtinClick())).toBe("builtin");
    expect(browserOfToolCall(chromeClick())).toBe("chrome");
    expect(browserOfToolCall(toolCall("browser_dialog", { tabId: "external:instance-a:1", action: "accept" }))).toBe("chrome");
  });

  it("browser_tabs 不带浏览器：null", async () => {
    expect(browserOfToolCall(tabs())).toBeNull();
  });

  it("不是浏览器工具、旧的 ftai_chrome 调用：null", async () => {
    expect(browserOfToolCall(toolCall("chat_create", { prompt: "x" }, "ftai_app"))).toBeNull();
    expect(browserOfToolCall(toolCall("chrome_click", { tabId: "external:instance-a:42" }, "ftai_chrome"))).toBeNull();
  });

  it.each([["参数是 null", null], ["参数是字符串", "{\"tabId\":\"external:a:1\"}"], ["tabId 不是字符串", { tabId: 42 }], ["编号认不出", { tabId: "tab-1" }], ["browser 取值不认识", { browser: "firefox", url: "https://a.example/" }]])(
    "坏数据（%s）：不抛错，返回 null", (_label, args) => {
      const tool = args && typeof args === "object" && "browser" in args ? "browser_open" : "browser_click";
      expect(() => browserOfToolCall(toolCall(tool, args))).not.toThrow();
      expect(browserOfToolCall(toolCall(tool, args))).toBeNull();
    });
});

describe("截图与旧对话", () => {
  const shot = (namespace: string, tool: string, tabId: string) => ({
    ...toolCall(tool, { tabId }, namespace),
    contentItems: [{ type: "inputImage", imageUrl: "data:image/png;base64,iVBORw0KGgo=" }, { type: "inputText", text: "{\"status\":\"ok\"}" }],
  } as ToolItem);

  it("Chrome 截图（browser_screenshot + external: 编号）与内置截图一致：留在轨迹里单独作为一步，不并进无标题浏览器子组", async () => {
    const chromeShot = shot("ftai_browser", "browser_screenshot", "external:instance-a:42");
    expect(isBrowserScreenshotItem(chromeShot)).toBe(true);
    const out = collapseBrowserToolBlocks([block(chromeClick()), block(chromeShot)]);
    expect(out.map((entry) => entry.type)).toEqual(["browserActivity", "tool"]);
  });

  it("旧的 ftai_chrome 记录（包括它的截图）维持通用显示：不折叠、不按新截图识别、不报错", async () => {
    const legacyClick = toolCall("chrome_click", { tabId: "external:instance-a:42", ref: "e1" }, "ftai_chrome");
    const legacyShot = shot("ftai_chrome", "chrome_screenshot", "external:instance-a:42");
    const blocks = [block(legacyClick), block(legacyShot)];
    expect(() => collapseBrowserToolBlocks(blocks)).not.toThrow();
    expect(collapseBrowserToolBlocks(blocks)).toEqual(blocks);
    expect(isBrowserScreenshotItem(legacyShot)).toBe(false);
  });

  it("旧对话里内置与 Chrome 旧调用相邻：内置的照旧折叠，Chrome 旧调用单独按通用样式", async () => {
    const legacyChrome = toolCall("chrome_read", { tabId: "external:instance-a:42" }, "ftai_chrome");
    const out = collapseBrowserToolBlocks([block(builtinClick()), block(legacyChrome), block(builtinClick())]);
    expect(out.map((entry) => entry.type)).toEqual(["browserActivity", "tool", "browserActivity"]);
  });
});

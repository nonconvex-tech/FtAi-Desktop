// @vitest-environment jsdom
import { createElement } from 'react';
import { describe, expect, it } from 'vitest';
import type { AppLocale } from '@/i18n';
import type { ChatBlock, ChatItem } from '@/types';
import { browserOfToolCall, collapseBrowserToolBlocks, isBrowserScreenshotItem } from '@/lib/chat-browser-activity';
import { Blocks } from '@/components/react/chat/Blocks';
import { renderFixture } from './helpers/react-render';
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

/** 折叠行标题。running 时按流式期间渲染，并把最后一次调用标成进行中（组件只在流式且有进行中的调用时显示「正在」）。 */
async function label(items: ToolItem[], locale: AppLocale, running = false): Promise<string> {
  const f = await renderFixture();
  try {
    await f.app.foundation.preferences.setLocale(locale);
    if (running) items = items.map((item, index) => index === items.length - 1 ? { ...item, status: 'inProgress' } as ToolItem : item);
    await f.render(createElement(Blocks, { blocks: items.map(block), streaming: running }));
    return f.el.querySelector('.transcript-group-row > span')?.textContent?.trim() ?? '';
  } finally { await f.dispose(); }
}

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

describe("折叠那一行的文案", () => {
  it("只用了内置：「已使用内置浏览器」", async () => {
    expect(await label([builtinOpen(), builtinClick(), tabs()], "zh-CN")).toBe("已使用内置浏览器");
  });

  it("只用了 Chrome：「已使用 Chrome」", async () => {
    expect(await label([chromeOpen(), chromeClick()], "zh-CN")).toBe("已使用 Chrome");
  });

  it("两种都用了：「已使用浏览器」", async () => {
    expect(await label([builtinClick(), chromeClick()], "zh-CN")).toBe("已使用浏览器");
    expect(await label([chromeOpen(), builtinOpen()], "zh-CN")).toBe("已使用浏览器");
  });

  it("browser_tabs 不影响判断：列标签页 + Chrome 动作仍是「已使用 Chrome」", async () => {
    expect(await label([tabs(), chromeClick(), tabs()], "zh-CN")).toBe("已使用 Chrome");
  });

  // 英文原文逐字相等
  it("英文：Used the built-in browser / Used Chrome / Used browsers", async () => {
    expect(await label([builtinClick()], "en-US")).toBe("Used the built-in browser");
    expect(await label([chromeClick()], "en-US")).toBe("Used Chrome");
    expect(await label([builtinClick(), chromeClick()], "en-US")).toBe("Used browsers");
  });

  it("一组里只有 browser_tabs：按内置显示（中英文）", async () => {
    expect(await label([tabs()], "zh-CN")).toBe("已使用内置浏览器");
    expect(await label([tabs(), tabs()], "en-US")).toBe("Used the built-in browser");
  });

  it("旧对话里的 ftai_browser 记录（合并工具名之前的调用、没有 tabId 的旧调用）：显示同以前", async () => {
    expect(await label([toolCall("browser_click", {}), toolCall("browser_snapshot", {})], "zh-CN")).toBe("已使用内置浏览器");
    expect(await label([toolCall("browser_click", {})], "en-US")).toBe("Used the built-in browser");
  });
});

describe("进行中的折叠行", () => {
  it.each([
    ["只用了内置", "正在使用内置浏览器", "Using the built-in browser", () => [builtinOpen(), builtinClick()]],
    ["只用了 Chrome", "正在使用 Chrome", "Using Chrome", () => [chromeOpen(), chromeClick()]],
    ["两种都用了", "正在使用浏览器", "Using browsers", () => [builtinClick(), chromeClick()]],
    ["列标签页 + Chrome 动作", "正在使用 Chrome", "Using Chrome", () => [tabs(), chromeClick()]],
    ["只有 browser_tabs", "正在使用内置浏览器", "Using the built-in browser", () => [tabs()]],
    ["没有标签页编号的旧记录", "正在使用内置浏览器", "Using the built-in browser", () => [toolCall("browser_click", {}), toolCall("browser_snapshot", {})]],
  ] as const)("%s：「%s」/「%s」", async (_label, zh, en, items) => {
    expect(await label(items(), "zh-CN", true)).toBe(zh);
    expect(await label(items(), "en-US", true)).toBe(en);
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

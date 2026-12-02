import { describe, expect, it } from "vitest";
import { browserDynamicTools } from "./helpers/browser-tool-harness";
import { browserOfToolCall, isBrowserScreenshotItem, isBrowserToolBlock } from "@/lib/chat-browser-activity";
import type { AppLocale } from "@/i18n";
import type { ChatBlock, ChatItem } from "@/types";

/**
 * 工具名契约：工具声明里的名字与界面识别（chat-browser-activity.ts）用的名字对齐。
 */

type Spec = { type: "namespace"; name: string; description: string; tools: Tool[] };
type Tool = { type: "function"; name: string; description: string; inputSchema: { properties: Record<string, any>; required: string[]; additionalProperties: boolean } };

const SWITCHES = [true, false];

function spec(locale: AppLocale, chromeEnabled: boolean): Spec {
  const value = (browserDynamicTools as unknown as (l: AppLocale, o: { chromeEnabled: boolean }) => Spec)(locale, { chromeEnabled });
  expect(value.type).toBe("namespace");
  return value;
}

describe("工具名契约：声明的名字与界面识别对齐（同时加载两侧）", () => {
  const item = (fields: Partial<Extract<ChatItem, { type: "dynamicToolCall" }>>): ChatItem => ({
    type: "dynamicToolCall", id: "c1", namespace: "ftai_browser", tool: "browser_click", arguments: {},
    status: "completed", contentItems: null, success: true, durationMs: null, ...fields,
  } as ChatItem);
  const block = (value: ChatItem): ChatBlock => ({ type: "tool", item: value } as ChatBlock);

  it.each(SWITCHES)("开关%s：声明的每个工具，界面都认得出是浏览器调用；截图单独认出", (chromeEnabled) => {
    const value = spec("en-US", chromeEnabled);
    for (const declared of value.tools) {
      const call = item({ namespace: value.name, tool: declared.name, arguments: { tabId: "browser:a1" } });
      if (declared.name === "browser_screenshot") {
        expect(isBrowserScreenshotItem(call), declared.name).toBe(true);
      } else {
        expect(isBrowserToolBlock(block(call)), declared.name).toBe(true);
      }
    }
  });

  it("带 tabId 的工具：界面按编号前缀判断浏览器，与分派用的前缀一致", () => {
    const value = spec("en-US", true);
    for (const declared of value.tools.filter((entry) => entry.inputSchema.required.includes("tabId"))) {
      expect(browserOfToolCall(item({ tool: declared.name, arguments: { tabId: "browser:a1" } })), declared.name).toBe("builtin");
      expect(browserOfToolCall(item({ tool: declared.name, arguments: { tabId: "external:instance-a:1" } })), declared.name).toBe("chrome");
    }
  });
});

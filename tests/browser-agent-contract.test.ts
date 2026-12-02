import { test, expect } from "vitest";
import { browserDynamicTools, declaredBrowserTool } from "./helpers/browser-tool-harness";
import { browserAgentIpc } from "@shared/ipc/browser-agent";
import {
  BROWSER_AGENT_PAGE_TOOLS,
  BROWSER_AGENT_TAB_TOOLS,
  BROWSER_AGENT_TOOL_NAMESPACE,
  isBrowserAgentPageTool,
  type BrowserAgentPageTool,
} from "@shared/browser/agent/browser-agent-contract";

const PAGE_TOOL_NAMES = Object.keys(BROWSER_AGENT_PAGE_TOOLS) as BrowserAgentPageTool[];
const AGENT_CONTRACTS = Object.values(browserAgentIpc);

test("每个页面工具都指向 browserAgentIpc 里登记的契约", () => {
  for (const tool of PAGE_TOOL_NAMES) {
    expect(AGENT_CONTRACTS).toContain(BROWSER_AGENT_PAGE_TOOLS[tool].ipc);
  }
});

test("断开调试连接不属于任何页面工具：模型调不到它", () => {
  for (const tool of PAGE_TOOL_NAMES) {
    expect(BROWSER_AGENT_PAGE_TOOLS[tool].ipc).not.toBe(browserAgentIpc.detach);
  }
});

test("通道名不重复，且都带既有的 ftai_browser 前缀", () => {
  const channels = AGENT_CONTRACTS.map((contract) => contract.channel);
  expect(new Set(channels).size).toBe(channels.length);
  for (const channel of channels) {
    expect(channel.startsWith("ftai_browser_agent_")).toBe(true);
  }
});

test("页面工具与标签工具不重叠：一个工具不能既走 IPC 又只改前端状态", () => {
  for (const tool of BROWSER_AGENT_TAB_TOOLS) {
    expect(isBrowserAgentPageTool(tool)).toBe(false);
  }
});

// —— 声明侧与契约侧的一致性：两侧各自的单测都绿、合起来是断的，只有这里测得到 ——

// browser_dialog 只有 Chrome 支持（内置弹窗由用户自己点，与 Chrome 不支持上传同理），不在内置契约表里，单独列出。
// 扩展开关关闭时不声明它，所以按开关分两档核对；直接用 browserDynamicTools(locale, { chromeEnabled })，
// 不经 declaredBrowserToolNames（它不带开关参数，取哪一档由实现定）
const CHROME_ONLY_TOOLS = ["browser_dialog"];
function declaredNames(chromeEnabled: boolean): string[] {
  const spec = browserDynamicTools("en-US", { chromeEnabled });
  if (spec.type !== "namespace") throw new Error("browser namespace missing");
  return spec.tools.map((item) => item.name);
}
const builtinContracted = () => [...Object.keys(BROWSER_AGENT_PAGE_TOOLS), ...BROWSER_AGENT_TAB_TOOLS];

test("扩展开关开：工具声明 = 契约里的全部工具 + 只支持 Chrome 的 browser_dialog，不多不少", () => {
  expect([...new Set(declaredNames(true))].sort()).toStrictEqual([...new Set([...builtinContracted(), ...CHROME_ONLY_TOOLS])].sort());
});

test("扩展开关关：工具声明 = 契约里的全部工具，不声明 browser_dialog，不多不少", () => {
  expect([...new Set(declaredNames(false))].sort()).toStrictEqual([...new Set(builtinContracted())].sort());
  expect(declaredNames(false)).not.toContain("browser_dialog");
});

test.each(["zh-CN", "en-US"] as const)("%s 所有浏览器工具都要求展示标题，说明同一份", (locale) => {
  const spec = browserDynamicTools(locale);
  if (spec.type !== "namespace") throw new Error("Expected browser tool namespace");
  const description = (declaredBrowserTool("browser_open").inputSchema.properties.display_title as { description: string }).description;
  expect(description.trim()).toBeTruthy();
  for (const item of spec.tools) {
    if (item.type !== "function") continue;
    const schema = item.inputSchema as {
      properties: Record<string, { type: string; description: string }>;
      required: string[];
    };
    expect(schema.required.filter((name) => name === "display_title")).toHaveLength(1);
    expect(schema.properties.display_title).toEqual({ type: "string", description });
  }
});

test("namespace 名与契约一致", () => {
  const spec = browserDynamicTools("en-US");
  expect(spec.name).toBe(BROWSER_AGENT_TOOL_NAMESPACE);
});

// —— 对话容器模型的工具形状（与 Chrome 工具对齐）——

test.each(["zh-CN", "en-US"] as const)("%s 除新开标签页和列表外，每个工具都必须带 tabId；新开标签页不带", (locale) => {
  const spec = browserDynamicTools(locale);
  if (spec.type !== "namespace") throw new Error("browser namespace missing");
  const description = (declaredBrowserTool("browser_click").inputSchema.properties.tabId as { description: string }).description;
  expect(description.trim()).toBeTruthy();
  for (const item of spec.tools) {
    if (item.type !== "function") continue;
    const schema = item.inputSchema as { properties: Record<string, { type?: string; description?: string }>; required: string[] };
    if (item.name === "browser_open" || item.name === "browser_tabs") {
      expect(schema.properties).not.toHaveProperty("tabId");
      continue;
    }
    expect(schema.required).toContain("tabId");
    expect(schema.properties.tabId).toEqual({ type: "string", description });
  }
});

test("browser_navigate 的 url 与 direction 都是可选参数（二选一由处理器校验），direction 只能是 back 或 forward", () => {
  const spec = browserDynamicTools("en-US");
  if (spec.type !== "namespace") throw new Error("browser namespace missing");
  const navigate = spec.tools.find((item) => item.name === "browser_navigate");
  const schema = (navigate as { inputSchema: { properties: Record<string, Record<string, unknown>>; required: string[] } }).inputSchema;
  expect(schema.required).not.toContain("url");
  expect(schema.required).not.toContain("direction");
  expect(schema.properties.url).toMatchObject({ type: "string" });
  expect(schema.properties.direction).toMatchObject({ type: "string", enum: ["back", "forward"] });
});

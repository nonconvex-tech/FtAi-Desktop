import { test, expect } from "vitest";
import { browserDynamicTools, declaredBrowserTool, declaredBrowserToolNames, browserToolPrompts } from "./helpers/browser-tool-harness";
import { browserAgentIpc } from "@shared/ipc/browser-agent";
import {
  BROWSER_AGENT_PAGE_TOOLS,
  BROWSER_AGENT_TAB_TOOLS,
  BROWSER_AGENT_TOOL_NAMESPACE,
  isBrowserAgentPageTool,
  type BrowserAgentPageTool,
} from "@shared/browser/agent/browser-agent-contract";
import zhCN from "@/i18n/messages/zh-CN.ts";
import enUS from "@/i18n/messages/en-US.ts";
import * as browserActionPolicy from "@shared/browser/agent/browser-action-policy";

const PAGE_TOOL_NAMES = Object.keys(BROWSER_AGENT_PAGE_TOOLS) as BrowserAgentPageTool[];
const AGENT_CONTRACTS = Object.values(browserAgentIpc);

test("每个页面工具都指向 browserAgentIpc 里登记的契约", () => {
  for (const tool of PAGE_TOOL_NAMES) {
    expect(AGENT_CONTRACTS).toContain(BROWSER_AGENT_PAGE_TOOLS[tool].ipc);
  }
});

// 前进后退要先查会去到哪一条记录、按那条记录的站点审批（historyPeek）；它与 detach 一样不对应任何工具
test("没有声明了却没人用的死通道：除断开调试连接与查历史记录外，每个契约都有页面工具使用", () => {
  const used = new Set<unknown>(PAGE_TOOL_NAMES.map((tool) => BROWSER_AGENT_PAGE_TOOLS[tool].ipc));
  used.add(browserAgentIpc.detach);
  used.add((browserAgentIpc as Record<string, unknown>).historyPeek);
  for (const contract of AGENT_CONTRACTS) {
    expect(used).toContain(contract);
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

// 动作不按 consequence 或类别审批，decideBrowserAction 已删除：系统只审批「访问这个站点」，在权限入口里做。
// 动作类别保留：写操作发出前登记 Agent 动作要用
test("动作策略不再导出 decideBrowserAction；每个页面工具仍声明动作类别（登记 Agent 动作要用）", () => {
  expect(browserActionPolicy).not.toHaveProperty("decideBrowserAction");
  const categories = new Set(["read", "scroll", "wait", "navigate", "interact"]);
  for (const tool of PAGE_TOOL_NAMES) {
    expect(categories.has(BROWSER_AGENT_PAGE_TOOLS[tool].category), tool).toBe(true);
  }
});

test("导航类工具共用同一个通道：导航后作废 ref 的逻辑只该有一处", () => {
  const navigationContracts = new Set(
    (["browser_open", "browser_navigate", "browser_reload"] as const).map(
      (tool) => BROWSER_AGENT_PAGE_TOOLS[tool].ipc,
    ),
  );
  expect(navigationContracts.size).toBe(1);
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

test("内置弹窗处理通道已删除：契约表里没有 browser_dialog，也没有 dialog 通道与 ftai_browser_agent_dialog", () => {
  expect(Object.keys(BROWSER_AGENT_PAGE_TOOLS)).not.toContain("browser_dialog");
  expect(browserAgentIpc).not.toHaveProperty("dialog");
  expect(AGENT_CONTRACTS.map((contract) => contract.channel)).not.toContain("ftai_browser_agent_dialog");
});

test("中英双语声明同一批工具", () => {
  expect(declaredBrowserToolNames("zh-CN").sort())
    .toStrictEqual(declaredBrowserToolNames("en-US").sort());
});

// 所有工具都没有 consequence 参数
test("所有工具的 schema 都没有 consequence（交互类也不再要求模型自报）", () => {
  for (const chromeEnabled of [false, true]) {
    const spec = browserDynamicTools("en-US", { chromeEnabled });
    if (spec.type !== "namespace") throw new Error("browser namespace missing");
    for (const item of spec.tools) {
      if (item.type !== "function") continue;
      const schema = item.inputSchema as { properties?: Record<string, unknown>; required?: string[] };
      expect(schema.properties ?? {}, item.name).not.toHaveProperty("consequence");
      expect(schema.required ?? [], item.name).not.toContain("consequence");
    }
  }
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

// 只锁类别（decideBrowserAction 已删除）
test("重新加载归导航类", () => {
  expect(BROWSER_AGENT_PAGE_TOOLS.browser_reload?.category).toBe("navigate");
});

test.each(["zh-CN", "en-US"] as const)("%s 有命令超时的错误提示与重新加载的工具描述", (locale) => {
  expect(browserToolPrompts(locale).errorHints.command_timeout?.trim()).toBeTruthy();
  expect(declaredBrowserTool("browser_reload").description.trim()).toBeTruthy();
});

test("中英文错误提示覆盖同一批错误码，且都为非空", () => {
  const zh = browserToolPrompts("zh-CN").errorHints;
  const en = browserToolPrompts("en-US").errorHints;
  expect(Object.keys(zh).sort()).toStrictEqual(Object.keys(en).sort());
  for (const hint of [...Object.values(zh), ...Object.values(en)]) {
    expect(hint.trim().length).toBeGreaterThan(0);
  }
});

// 写操作卡、Chrome 离开卡去掉，文案一并删除；
// 旧选项 chat.approval.allowSiteForSession 也删掉，由站点卡取代
test("写操作卡与离开卡、Chrome 旧的打开 / 读取卡的标题文案，以及旧的「本次会话内允许该站点」选项都已删除（中英文）", () => {
  for (const messages of [zhCN, enUS]) {
    const titles = ((messages.chat as Record<string, unknown>).browserApproval ?? {}) as Record<string, unknown>;
    for (const tool of PAGE_TOOL_NAMES) {
      if (BROWSER_AGENT_PAGE_TOOLS[tool].category !== "interact") continue;
      expect(titles, tool).not.toHaveProperty(tool);
    }
    expect(titles).not.toHaveProperty("chrome_write");
    expect(titles).not.toHaveProperty("chrome_leave");
    // Chrome 旧的进站卡、读取卡标题也删除（由站点卡取代）
    expect(titles).not.toHaveProperty("chrome_open");
    expect(titles).not.toHaveProperty("chrome_read");
    expect(messages.chat.approval).not.toHaveProperty("allowSiteForSession");
  }
});

test.each(["zh-CN", "en-US"] as const)("%s 浏览器命名空间包含延迟加载索引且不再受 0.12 的 1024 字符上限限制", locale => {
  // 0.14 Rust 宿主已无 thread/start 1024 字符动态工具限制；通用浏览器操作指南与延迟加载工具索引由 browser_tabs 移入 tool:browser，
  // 因此放宽 legacy <= 1024 断言，并核对 browser_tabs 已精简且命名空间引导 tool_search。
  const spec = browserDynamicTools(locale);
  expect(spec.type).toBe("namespace");
  if (spec.type !== "namespace") throw new Error("browser namespace missing");
  expect(spec.description).toContain("tool_search");
  expect(declaredBrowserTool("browser_tabs").description.length).toBeLessThanOrEqual(500);
});

// —— 对话容器模型的工具形状（与 Chrome 工具对齐）——

test("工具清单：删掉「留给用户」和单独的前进、后退；前进后退并进 browser_navigate", () => {
  const declared = declaredBrowserToolNames("zh-CN");
  for (const removed of ["browser_mark_for_user", "browser_back", "browser_forward"]) {
    expect(declared).not.toContain(removed);
  }
  expect(declared).toContain("browser_navigate");
  expect([...BROWSER_AGENT_TAB_TOOLS].sort()).toStrictEqual(["browser_close", "browser_keep", "browser_show", "browser_tabs"]);
  expect(BROWSER_AGENT_PAGE_TOOLS.browser_navigate.category).toBe("navigate");
});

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

test.each(["zh-CN", "en-US"] as const)("%s 提示词：有列表、导航、tabId、direction 的说明，没有「留给用户」和单独的前进后退", (locale) => {
  const navigate = declaredBrowserTool("browser_navigate");
  for (const description of [
    declaredBrowserTool("browser_tabs").description,
    navigate.description,
    (navigate.inputSchema.properties.tabId as { description: string }).description,
    (navigate.inputSchema.properties.direction as { description: string }).description,
  ]) {
    expect(description.trim()).toBeTruthy();
  }
  for (const removed of ["browser_mark_for_user", "browser_back", "browser_forward"]) {
    expect(declaredBrowserToolNames(locale)).not.toContain(removed);
  }
  const hints = browserToolPrompts(locale).errorHints;
  expect(hints.tab_not_found?.trim()).toBeTruthy();
  expect(hints.tab_not_closable?.trim()).toBeTruthy();
});

test("提示词写明：用户的标签页能操作但不能关；每次 browser_open 都新开标签页", () => {
  const description = (name: string) => declaredBrowserTool(name).description;
  expect(description("browser_tabs")).toContain("handedOver");
  expect(description("browser_tabs")).toContain("shown");
  expect(description("browser_tabs")).not.toMatch(/\bactive\b/);
  expect(description("browser_close")).toMatch(/cannot close/i);
  expect(description("browser_open")).toMatch(/new tab/i);
});

// 命名空间说明随扩展开关分两档；开关关闭时保留这条规则，开关打开时由 browser 参数的规则接替
test("开关关闭时命名空间写明：用户点名要 Chrome 时不能拿内置浏览器代替", () => {
  const describe = (locale: "zh-CN" | "en-US") =>
    (browserDynamicTools as unknown as (l: string, o: { chromeEnabled: boolean }) => { description: string })(locale, { chromeEnabled: false }).description;
  expect(describe("en-US")).toMatch(/do not substitute the built-in browser/i);
});

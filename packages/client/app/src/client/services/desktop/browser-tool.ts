/**
 * Agent 浏览器工具的执行入口：按标签页编号前缀把宿主推来的调用分给两个后端（browser-tool-builtin / chrome-tool），
 * 交回统一的内部结果 `BrowserToolOutcome`。
 *
 * 工具的声明、给模型的说明与结果的整理（不可信边界、错误码对照、提示）都在宿主插件 browser（Rust 宿主）里，
 * 这里不拼给模型的文字。工具名的集合由插件的类型 `BrowserToolName` 给出，名字对不上编译不过。
 */

import { BROWSER_CHROME_ONLY_TOOLS, browserKindOfTabId } from "@shared/browser/agent/browser-agent-contract";
import { isBrowserTabKeepPurpose } from "../../lib/browser/agent/browser-tab-lease.ts";
import type { BrowserToolBackends, BrowserToolName, BrowserToolOutcome, BrowserToolService, BrowserToolTab } from "../browser-tool.service.ts";
import { browserAgentInvoke, runBuiltinTool } from "./browser-tool-builtin.ts";
import { listChromeTabs, runChromeTool, type ChromeListedTab } from "./chrome-tool.ts";

/** 统一入口自己判定的错误（认不出的编号、未知工具、选浏览器参数不对）。 */
function toolError(code: string, details?: unknown): BrowserToolOutcome {
  return { kind: "error", source: "tool", code, ...(details !== undefined ? { details } : {}) };
}

/**
 * 一次列出两种浏览器在本对话的标签页。
 *
 * 每条带 browser 字段，字段取两边并集（内置有 shown，Chrome 的小窗有 isPopupWindow）。Chrome 用不了（未连接、版本 / 档位不符、
 * 平台不支持……）时不报错，内置照列，另附 Chrome 不可用的码，由宿主配上与同码在 Chrome 动作失败时一样的提示。
 */
async function listAllTabs(backends: BrowserToolBackends): Promise<BrowserToolOutcome> {
  const { builtin, chrome } = backends;
  const tabs: ((BrowserToolTab & { browser: "builtin" }) | ChromeListedTab)[] = builtin.listTabs()
    .map((tab) => ({ ...tab, browser: "builtin" as const }));
  if (!chrome) return { kind: "tabs", tabs };
  const listed = await listChromeTabs(chrome);
  if (listed.ok) return { kind: "tabs", tabs: [...tabs, ...listed.tabs] };
  return { kind: "tabs", tabs, chromeUnavailable: { code: listed.code, ...(listed.upgrade !== undefined ? { upgrade: listed.upgrade } : {}) } };
}

/**
 * 执行一次浏览器调用：按标签页编号前缀分派，browser_open 看 browser 参数（不填用内置）。
 *
 * 认不出的编号、扩展开关关闭时的 Chrome 编号一律报 tab_not_found，两个后端都不碰；
 * 选浏览器的参数认不出、或开关关闭时选了 Chrome，报参数不合法而不是自作主张换成内置——
 * 用户点名 Chrome 时悄悄用内置代替，正是提示词不许的「自行换浏览器」。
 */
export async function runBrowserTool(
  tool: BrowserToolName,
  args: Record<string, unknown>,
  backends: BrowserToolBackends,
): Promise<BrowserToolOutcome> {
  const { builtin, chrome } = backends;
  // 扩展开关关闭时宿主不声明只支持 Chrome 的工具；硬调与其他未声明工具一样报未知
  if (!chrome && (BROWSER_CHROME_ONLY_TOOLS as readonly string[]).includes(tool)) return toolError("unknown_tool");
  // 标签工具不碰页面，也就不要权限
  if (tool === "browser_tabs") return listAllTabs(backends);

  // 参数在分派之前校验，两种浏览器的标签一样报出错的参数
  if (tool === "browser_show" && typeof args.visible !== "boolean") return toolError("invalid_params", { field: "visible" });
  if (tool === "browser_keep" && !isBrowserTabKeepPurpose(args.purpose)) return toolError("invalid_params", { field: "purpose" });
  const tabBrowser = browserKindOfTabId(args.tabId);
  // Chrome 的标签在用户自己的 Chrome 里，右栏显示不了；宿主已先拒绝，这里兜底，同一个码
  if (tool === "browser_show" && tabBrowser === "chrome") return toolError("show_unavailable");
  // 轮末只关内置的临时标签，Chrome 的标签不受影响，标记照常成功、不起作用：一个扩展请求都不发，也不算这一轮用过 Chrome
  if (tool === "browser_keep" && tabBrowser === "chrome" && chrome) return { kind: "ok" };

  if (tool === "browser_open") {
    const choice = args.browser === undefined ? "builtin" : args.browser;
    if (choice === "builtin") return runBuiltinTool(tool, args, builtin);
    if (choice === "chrome" && chrome) return runChromeTool(tool, args, chrome);
    return toolError("invalid_params", { field: "browser" });
  }

  if (tabBrowser === "builtin") return runBuiltinTool(tool, args, builtin);
  if (tabBrowser === "chrome" && chrome) return runChromeTool(tool, args, chrome);
  return toolError("tab_not_found");
}

export const browserToolServiceDesktop: BrowserToolService = {
  run: runBrowserTool,
  invoke: browserAgentInvoke,
};

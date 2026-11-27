/**
 * Agent 浏览器能力的跨边界契约：工具名、工具走的 IPC 契约、工具与动作类别的对应关系。
 *
 * 主进程注册 handler 和 Renderer 声明工具都从这里与 `@shared/ipc/browser-agent` 取值，
 * 两侧不各写一份字面量。漏配一处由 `tests/browser-agent-contract.test.ts` 拦下——两侧各自的
 * 单测都绿、合起来是断的，这类缺陷只有同时加载两边的测试能发现。
 */

import type { BrowserActionCategory } from "./browser-action-policy.ts";
import { browserAgentIpc, type BrowserAgentCommand } from "../../ipc/browser-agent.ts";
import type { InvokeContract } from "../../ipc/contract.ts";
import { isBrowserTabId } from "../browser-schema.ts";
import { parseExternalTabId } from "../external/protocol.ts";

/**
 * 操作页面的工具：按页面所在的站点要权限，参数在要权限之前校验。
 *
 * open / navigate / reload 共用同一个导航契约：在主进程侧只差一个动作参数（open、back、forward、reload），
 * 拆成多个 handler 会让「导航后作废 ref」这件事散到多处。
 * 前进、后退并在 browser_navigate 里；browser_open 每次新开标签页。
 * Chrome 用同一套工具；只有 Chrome 支持的 browser_dialog 不在这张表里（见 BROWSER_CHROME_ONLY_TOOLS）。
 * 断开调试连接（`browserAgentIpc.detach`）不属于任何工具，模型调不到。
 */
export const BROWSER_AGENT_PAGE_TOOLS = {
  browser_open: { category: "navigate", ipc: browserAgentIpc.navigate },
  browser_navigate: { category: "navigate", ipc: browserAgentIpc.navigate },
  browser_reload: { category: "navigate", ipc: browserAgentIpc.navigate },
  browser_snapshot: { category: "read", ipc: browserAgentIpc.snapshot },
  browser_read: { category: "read", ipc: browserAgentIpc.read },
  browser_screenshot: { category: "read", ipc: browserAgentIpc.screenshot },
  browser_click: { category: "interact", ipc: browserAgentIpc.click },
  browser_hover: { category: "interact", ipc: browserAgentIpc.hover },
  browser_fill: { category: "interact", ipc: browserAgentIpc.fill },
  browser_type: { category: "interact", ipc: browserAgentIpc.type },
  browser_select: { category: "interact", ipc: browserAgentIpc.select },
  browser_upload: { category: "interact", ipc: browserAgentIpc.upload },
  browser_press: { category: "interact", ipc: browserAgentIpc.press },
  browser_scroll: { category: "scroll", ipc: browserAgentIpc.scroll },
  // 拖拽只认坐标，与点击同属会改动页面的交互
  browser_drag: { category: "interact", ipc: browserAgentIpc.drag },
  browser_wait: { category: "wait", ipc: browserAgentIpc.wait },
} as const satisfies Record<
  string,
  { category: BrowserActionCategory; ipc: InvokeContract<BrowserAgentCommand, unknown> }
>;

export type BrowserAgentPageTool = keyof typeof BROWSER_AGENT_PAGE_TOOLS;

/**
 * 列标签、关标签、把标签显示给用户或收起、给标签打「留下」标记，都不碰页面内容。
 *
 * 这些工具不经 IPC：标签页与归属都在 Renderer 的 store 里，turn 边界也只有前端知道。
 * 它们同样不要站点权限——没有页面动作可言。
 */
export const BROWSER_AGENT_TAB_TOOLS = [
  "browser_tabs",
  "browser_close",
  "browser_show",
  "browser_keep",
] as const;

export type BrowserAgentTabTool = (typeof BROWSER_AGENT_TAB_TOOLS)[number];
export type BrowserAgentTool = BrowserAgentPageTool | BrowserAgentTabTool;

/**
 * 只有 Chrome 支持的工具。browser_dialog 不在内置契约表里：
 * 内置网页弹窗由 Electron 弹原生框，模型经调试协议处理后原生框不会消失、会锁住整个窗口，所以内置只知道、不代点。
 * 扩展开关关闭时不声明这些工具；开关打开时在内置标签页上调用报 browser_action_unsupported。
 */
export const BROWSER_CHROME_ONLY_TOOLS = ["browser_dialog"] as const;
export type BrowserChromeOnlyTool = (typeof BROWSER_CHROME_ONLY_TOOLS)[number];

/** 模型看到的工具 namespace。 */
export const BROWSER_AGENT_TOOL_NAMESPACE = "ftai_browser";

export function isBrowserAgentPageTool(value: string): value is BrowserAgentPageTool {
  return Object.prototype.hasOwnProperty.call(BROWSER_AGENT_PAGE_TOOLS, value);
}

/**
 * 一套工具背后的两种浏览器。`browser_open` 的 `browser` 参数取这两个值，其余工具按标签页编号前缀分派。
 */
export const BROWSER_KINDS = ["builtin", "chrome"] as const;
export type BrowserKind = (typeof BROWSER_KINDS)[number];

/**
 * 标签页编号属于哪种浏览器：`browser:` 是内置，`external:` 是 Chrome，认不出返回 null。
 *
 * 工具层分派与界面折叠文案都用这一个判据：两边各写一份前缀规则，迟早会出现
 * 「分派给了 Chrome、界面却显示内置」这种对不上的情况。参数是 unknown，因为模型给的 tabId 可能不是字符串。
 */
export function browserKindOfTabId(tabId: unknown): BrowserKind | null {
  if (isBrowserTabId(tabId)) return "builtin";
  return parseExternalTabId(tabId) ? "chrome" : null;
}

import { BROWSER_BLANK_URL } from "@shared/browser/browser-navigation";
import type { BrowserTabOpenedBy } from "./agent/browser-tab-lease";

/**
 * 浏览器标签显示时要不要自动聚焦地址栏。
 *
 * 只有用户自己新开的空白标签（⌘T、新标签按钮）在显示时聚焦地址栏。agent 开的标签（openedBy 为 agent）
 * 先建空白页再跳转，原来只看网址是否空白，于是 agent 一开页就抢走用户在对话输入框里的焦点；
 * 本轮被 agent 用着的标签（带 agentTurnId）同样不聚焦。agent 开的标签任何时候被显示都不聚焦，包括日后用户点到它。
 */
export function shouldFocusAddressOnActivation(tab: {
  url: string;
  openedBy?: BrowserTabOpenedBy;
  agentTurnId?: string;
}): boolean {
  return tab.url === BROWSER_BLANK_URL && tab.openedBy !== "agent" && !tab.agentTurnId;
}

/**
 * 内置浏览器标签页的租约规则（对话容器模型，与 Chrome 的对话分组对齐）。
 *
 * 标签页归属看它在哪个对话的面板里（右栏或下方面板），这里不再记录「属于哪个对话」；
 * 「谁开的」单独记在 openedBy 上，创建时确定、随标签页持久化。
 * 标签页跨轮次保留：轮次结束只断开调试连接、清掉「正在操作」，一个页面都不关；
 * 对话归档时才关掉 agent 开的标签页，用户的永远不关。
 */

/** 标签页由谁打开。旧数据没有这个字段，一律按用户的处理。 */
export type BrowserTabOpenedBy = "agent" | "user";

/**
 * agent 能不能关这个标签页：只能关自己开的。
 * 用户开的、以及升级前没有来源记录的标签页一律不能关——宁可让 agent 少关一个页，也不误关用户的页。
 */
export function canAgentCloseTab(openedBy: BrowserTabOpenedBy | undefined): boolean {
  return openedBy === "agent";
}

/**
 * 轮次结束时要收尾的标签页：这一轮被 agent 用过的（不管是谁开的）。
 * 调用方据此断开调试连接、清掉「正在操作」标记，页面本身保留，下一轮可以接着用。
 */
export function planTurnEndCleanup(
  tabs: readonly { tabId: string; turnId: string | null }[],
  endingTurnId: string,
): readonly string[] {
  if (!endingTurnId) return [];
  return tabs.filter((tab) => tab.turnId === endingTurnId).map((tab) => tab.tabId);
}

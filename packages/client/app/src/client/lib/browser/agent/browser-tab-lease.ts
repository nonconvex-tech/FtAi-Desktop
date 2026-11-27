/**
 * 内置浏览器标签页的租约规则（对话容器模型，与 Chrome 的对话分组对齐）。
 *
 * 标签页归属看它在哪个对话的面板里（右栏或下方面板），这里不再记录「属于哪个对话」；
 * 「谁开的」单独记在 openedBy 上，创建时确定、随标签页持久化。
 * 照 Codex，agent 开的标签是临时的：一轮正常做完时，这一轮用过、没显示给用户、又没标「留下」（交付或交接）的 agent 标签
 * 关掉，其余被用过的只断开调试连接、清掉「正在操作」（规则见 {@link planTurnEnd}）；对话归档时关掉全部 agent 开的标签页。
 * 用户的标签永远不关。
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

/** 「留下」标记的用途（`browser_keep` 的 purpose 取值）：交付（给用户的结果页）或交接（下一轮还要接着用的页）。 */
export const BROWSER_TAB_KEEP_PURPOSES = ["deliverable", "handoff"] as const;
export type BrowserTabKeepPurpose = (typeof BROWSER_TAB_KEEP_PURPOSES)[number];

export function isBrowserTabKeepPurpose(value: unknown): value is BrowserTabKeepPurpose {
  return (BROWSER_TAB_KEEP_PURPOSES as readonly unknown[]).includes(value);
}

/** 标签上的「留下」标记：用途，以及打标记的那一轮。没有标记时标签记录上不带这个字段。 */
export interface BrowserTabKeep {
  purpose: BrowserTabKeepPurpose;
  turnId: string;
}

/**
 * 读快照里存的标记：形状不对（用途认不出、没有轮次）就当没有标记。
 * 宁可让一个交付的标签在之后某一轮被当作临时页关掉，也不让坏数据把临时页永远留着。
 */
export function parseBrowserTabKeep(value: unknown): BrowserTabKeep | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { purpose, turnId } = value as Record<string, unknown>;
  return isBrowserTabKeepPurpose(purpose) && typeof turnId === "string" && turnId ? { purpose, turnId } : undefined;
}

/** 轮末收尾要看的标签字段。 */
export interface BrowserTurnEndTab {
  tabId: string;
  /** 谁开的；旧数据没有，按用户的处理。 */
  openedBy: BrowserTabOpenedBy | undefined;
  /** 最近一次被 agent 操作的那一轮；释放之后为空。 */
  turnId: string | null | undefined;
  keep: BrowserTabKeep | undefined;
  /** 显示给用户过：模型要求显示过，或在右栏里显示过（不论是谁让它显示的）。 */
  displayed: boolean | undefined;
}

/** 轮末要做的事：关掉的标签与只释放（断开调试、清掉「正在操作」）的标签，两份不重叠。 */
export interface BrowserTurnEndPlan {
  close: readonly string[];
  release: readonly string[];
}

/**
 * 标记让这个标签在这一轮结束时留下吗（照 Codex）：
 * - 交付：标签本身就是给用户的成果，之后哪一轮结束都不关（改标成交接时按最后一次算，见调用方）；
 * - 交接：只保打标记的那一轮。下一轮又被用到、那一轮没再标，就在那一轮结束时关掉——用户接手后的页
 *   不能被下一轮当作临时页永远留着，也不能因为上一轮标过就一直关不掉。
 */
function keptThrough(keep: BrowserTabKeep | undefined, endingTurnId: string): boolean {
  if (!keep) return false;
  return keep.purpose === "deliverable" || keep.turnId === endingTurnId;
}

/**
 * 一轮结束时这个对话的标签怎么收尾。只看这一轮 agent 用过的标签，其余不动；用过的标签里，同时满足下面四条的才关，
 * 其余只释放：
 * - 这一轮正常做完（`completed`）。用户停止、出错或宿主退出时一个都不关：用户可能正要接手 agent 做到一半的页（例如
 *   停下来自己填完表单），下一轮也可能接着用；
 * - agent 自己开的。用户的、以及没有来源记录的旧标签按用户的算（同 {@link canAgentCloseTab}）；
 * - 没显示给用户过。用户看过的页可能已经登录、填写或正要接着看，不因模型没标记就收走，此后哪一轮都不关；
 * - 没标留下（见 {@link keptThrough}）。
 *
 * 「这一轮用过」只认标签上记的轮次：标签最近一次被 agent 操作的那一轮就是结束的这一轮。空轮次什么都不认，
 * 免得空串匹配到已释放（没有轮次）的标签。
 */
export function planTurnEnd(
  tabs: readonly BrowserTurnEndTab[],
  endingTurnId: string,
  completed: boolean,
): BrowserTurnEndPlan {
  const close: string[] = [];
  const release: string[] = [];
  if (!endingTurnId) return { close, release };
  for (const tab of tabs) {
    if (tab.turnId !== endingTurnId) continue;
    const temporary = completed && canAgentCloseTab(tab.openedBy) && !tab.displayed && !keptThrough(tab.keep, endingTurnId);
    (temporary ? close : release).push(tab.tabId);
  }
  return { close, release };
}

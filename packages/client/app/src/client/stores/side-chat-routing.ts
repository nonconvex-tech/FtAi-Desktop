export interface SideChatRoutingTab {
  id: string;
  kind: string;
}

export interface SideChatRoutingState {
  tabs: readonly SideChatRoutingTab[];
  activeTabId: string | null;
  lastVisibleTabId: string | null;
  panelOpen: boolean;
}

function isSideChat(
  tab: SideChatRoutingTab | undefined,
): tab is SideChatRoutingTab & { kind: "sideChat" } {
  return tab?.kind === "sideChat";
}

/**
 * 解析“在侧边对话中提问”的目标标签。
 *
 * 面板收起期间可能有后台动作改写 activeTabId，因此收起时必须以最后一次真正可见的标签为准；
 * 当前标签不是 Side Chat 时再按数组顺序选择最左侧 Side Chat。
 */
export function resolveSideChatTargetId(state: SideChatRoutingState): string | null {
  const referenceTabId = state.panelOpen ? state.activeTabId : state.lastVisibleTabId;
  const referenceTab = state.tabs.find((tab) => tab.id === referenceTabId);
  if (isSideChat(referenceTab)) return referenceTab.id;
  return state.tabs.find(isSideChat)?.id ?? null;
}

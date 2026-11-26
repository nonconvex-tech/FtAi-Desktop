/** 分屏时标签窗格所在的一侧。 */
export type WorkspacePaneSide = "left" | "right";
/** 标签可以移往的窗格：分屏的左 / 右两侧与底部 dock。 */
export type WorkspacePane = WorkspacePaneSide | "bottom";

export function oppositeSide(side: WorkspacePaneSide): WorkspacePaneSide {
  return side === "left" ? "right" : "left";
}

/** 完整视图里的一项：最前面的主视图固定标签，或某个内容标签。 */
export type FullViewItem = { kind: "main" } | { kind: "tab"; id: string };

/**
 * 完整视图里 ⌘⇧[ / ⌘⇧] 的目标：主视图固定在最前，与内容标签一起两端循环。
 * 活动标签已不在列表里时从主视图起算。
 */
export function adjacentFullViewItem(
  tabIds: readonly string[],
  activeTabId: string | null,
  mainViewActive: boolean,
  offset: -1 | 1,
): FullViewItem {
  const count = tabIds.length + 1;
  const tabIndex = mainViewActive || activeTabId === null ? -1 : tabIds.indexOf(activeTabId);
  const next = (tabIndex + 1 + offset + count) % count;
  return next === 0 ? { kind: "main" } : { kind: "tab", id: tabIds[next - 1] };
}

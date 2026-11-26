/**
 * 左右分栏的开合状态，自选主分栏、详情标签与市场页共用：用户可分别收起、展开两区；
 * 宽度放不下两区时自动收起右区并记下来源（auto），宽度恢复后再自动展开；用户主动关掉的不会因窗口变宽擅自出现。
 */
export interface SplitPanes {
  left: boolean;
  right: boolean;
  auto: "left" | "right" | null;
}

export const OPEN_SPLIT_PANES: SplitPanes = {
  left: true,
  right: true,
  auto: null,
};

/** 宽度变化后的开合：窄窗口只自动收起右区；放得下时只恢复系统收起的那一侧。 */
export function fitSplitPanes(
  panes: SplitPanes,
  canShowBoth: boolean,
): SplitPanes {
  if (!canShowBoth)
    return panes.left && panes.right
      ? { left: true, right: false, auto: "right" }
      : panes;
  return panes.auto ? OPEN_SPLIT_PANES : panes;
}

/** 槽里右侧按钮：收起右区，或重新展开右区；空间不足时切到右区独占，两区不会同时低于各自最小宽度。 */
export function toggleRightPane(
  panes: SplitPanes,
  canShowBoth: boolean,
): SplitPanes {
  if (!panes.left) return panes;
  if (panes.right) return { ...panes, right: false, auto: null };
  if (canShowBoth) return OPEN_SPLIT_PANES;
  return {
    left: false,
    right: true,
    auto: panes.auto === "right" ? "left" : null,
  };
}

/** 左区收起后槽里的恢复按钮：重新展开左区。 */
export function openLeftPane(
  panes: SplitPanes,
  canShowBoth: boolean,
): SplitPanes {
  if (!panes.right || panes.left) return panes;
  if (canShowBoth) return OPEN_SPLIT_PANES;
  return {
    left: true,
    right: false,
    auto: panes.auto === "left" ? "right" : null,
  };
}
